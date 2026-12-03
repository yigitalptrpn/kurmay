import os from "node:os";
import path from "node:path";
import {
  getSessionInfo,
  getSessionMessages,
  query,
  type HookCallbackMatcher,
  type HookEvent,
  type McpServerConfig,
  type McpServerStatus,
} from "@anthropic-ai/claude-agent-sdk";
import { activeMcpServers, buildAgentEnv, disabledMcpServers, isOffMcpTool } from "./config.js";
import { mcpStatus, toLights } from "./mcpStatus.js";
import { refreshModelContext } from "./models.js";
import {
  compactPercent,
  contextInfo,
  DEFAULT_OUTPUT_RESERVE,
  FORCE_NEW_PERCENT,
  tokensOfUsage,
  type ContextInfo,
} from "./context.js";
import { buildHooks } from "./hooks.js";
import { withUserPrompt } from "./agents.js";
import { dirSkillsFor, withDirSkills } from "./dirSkills.js";
import {
  apiErrorReason,
  backoffDelay,
  classifyError,
  type ClassifiedError,
  CONTINUE_PROMPT,
  MID_COMPACT_PROMPT,
  CONTINUE_PROMPT_SHORT,
  retrySettings,
  StallError,
  CLI_STALL_MIN_MS,
  withLiveResilience,
} from "./resilience.js";
import type { EventBus } from "./events.js";
import {
  RunCancelledError,
  type AgentDefinition,
  type AgentMetrics,
  type AgentRunResult,
  type ProviderConfig,
} from "./types.js";

/** Araç detayının log'a girmeden önce kesildiği sınır (kesilirse sonuna "…" gelir) */
const TOOL_DETAIL_MAX = 300;

/** Araç çağrısından insan-okur bir detay çıkarır (log için). Boş dönerse loglanmaz. */
function toolDetail(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const i = input as Record<string, unknown>;
  // Sıra bilgilendiricilikten geneli: Grep'te `pattern`, `path`'ten daha anlamlı
  // (yoksa desen yerine sadece aranan dizin loglanıyordu)
  for (const key of ["description", "file_path", "pattern", "path", "command", "url", "query"]) {
    const value = i[key];
    if (typeof value === "string" && value.trim()) {
      const detail = value.trim().replace(/\s+/g, " ");
      return detail.length > TOOL_DETAIL_MAX ? detail.slice(0, TOOL_DETAIL_MAX) + "…" : detail;
    }
  }
  return "";
}

const lineCount = (v: unknown): number => (typeof v === "string" && v ? v.split("\n").length : 0);

/**
 * Panel için araç çağrısının kod dostu alanları: dosya yolu, Bash komutu ve
 * düzenlemelerde yaklaşık +/− satır (değiştirilen bloğun eski/yeni satır sayısı —
 * gerçek diff değil, ama "ne kadar dokundu" hissi için yeterli).
 */
function toolFacts(
  tool: string,
  input: unknown,
): { file?: string; command?: string; added?: number; removed?: number } {
  if (!input || typeof input !== "object") return {};
  const i = input as Record<string, unknown>;
  const facts: { file?: string; command?: string; added?: number; removed?: number } = {};
  const file = i.file_path ?? i.notebook_path;
  if (typeof file === "string" && file) facts.file = file;
  if (tool === "Bash" && typeof i.command === "string") facts.command = i.command.slice(0, TOOL_DETAIL_MAX);
  if (tool === "Edit") {
    facts.added = lineCount(i.new_string);
    facts.removed = lineCount(i.old_string);
  } else if (tool === "MultiEdit" && Array.isArray(i.edits)) {
    facts.added = 0;
    facts.removed = 0;
    for (const e of i.edits as Array<Record<string, unknown>>) {
      facts.added += lineCount(e?.new_string);
      facts.removed += lineCount(e?.old_string);
    }
  } else if (tool === "Write") {
    facts.added = lineCount(i.content);
  }
  return facts;
}

/** Şema denemeleri tükendiğinde dönen işaret — akışı öldürmez, şemasız tekrara düşülür */
const SCHEMA_FAILED = Symbol("schema_failed");

/**
 * Denemeler arası taşınan oturum kimliği. SDK oturum kimliğini daha ilk
 * (system/init) mesajında verdiği için, bağlantı koşunun ortasında kopsa bile
 * elimizde kalır ve yeniden deneme resume ile yapılabilir.
 */
interface SessionHolder {
  id?: string;
  /** Eklenti (MCP) durumu bu ajan koşusunda bir kez bildirilir — yeniden denemelerde tekrarlanmaz */
  mcpReported?: boolean;
  /** Son denemede modelden hatasız en az bir mesaj geldi mi (ilerleme → bekleme sıfırlanır) */
  progressed?: boolean;
  /** Son denemede Claude Code'un bildirdiği hata kodu (assistant.error) — sınıflandırma için */
  apiError?: string;
  /** Konuşmanın bilinen son boyutu (token) — bağlam göstergesi ve özetleme kararı */
  contextTokens?: number;
  /** Bu ajan koşusunda bilinen bağlam penceresi — sonraki denemede liste alınamasa da kalsın */
  ctxInfo?: ContextInfo;
  /** Bu ajan koşusunda yazılan/düzenlenen dosyalar (tam yol → kaç kez) — konuşma bırakılıp
   *  yenisi açılırsa yeni konuşmaya "bunları zaten yaptın" diye bildirilir */
  written?: Map<string, number>;
  /** Yazma kapsamı dışında kaldığı için engellenen dosyalar (yazılmış sayılmaz) */
  blockedWrites?: Set<string>;
  /** İş ortasında özetleme bu ajan koşusunda kapatıldı (özetleme başarısız ya da işe yaramadı) */
  midCompactOff?: boolean;
  /** Ajanın bu koşuda yazdığı metinler, sırayla (alt ajan mesajları hariç) — yapılandırılmış
   *  çıktı gelmezse onay kartına ve sonraki ajana yalnızca son mesaj değil bunların tamamı gider */
  texts?: string[];
}

/** Tek ajan koşusunun sonucu + o koşuda yazılan tüm metin (yalnızca bu dosyanın içinde taşınır) */
type QueryResult = AgentRunResult & { fullText?: string };

/** Toplanan metnin üst sınırı (karakter) — aşılırsa SONU korunur (plan çoğunlukla sonda) */
const FULL_TEXT_MAX = 100_000;

/**
 * Ajanın koşu boyunca yazdıklarını tek metne toplar. SDK'nin sonuç metni yalnızca SON
 * mesajdır: model planı önceki bir mesajda yazıp "plan yukarıda" diye bitirdiyse plan
 * sonuçta yoktur. Son mesaj listede yoksa sona eklenir.
 */
function fullTextOf(texts: string[] | undefined, last: string): string {
  const parts = (texts ?? []).map((t) => t.trim()).filter(Boolean);
  const son = (last ?? "").trim();
  if (son && !parts.includes(son)) parts.push(son);
  const all = parts.join("\n\n");
  return all.length > FULL_TEXT_MAX ? "…\n" + all.slice(all.length - FULL_TEXT_MAX) : all;
}

/**
 * İş ortasında özetleme sinyali: ajanın konuşması eşiği (Ayarlar → özetleme eşiği)
 * geçti, tur Kurmay tarafından düzgünce kesildi (SDK `interrupt()`, Esc gibi) —
 * özetlenip kaldığı yerden sürdürülecek. Hata değil, deneme sayılmaz.
 */
class MidCompactSignal extends Error {
  constructor(readonly tokens: number) {
    super("bağlam eşiği geçti — özetlenecek");
  }
}

/** Dosya yazan araçlar */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** Yeni konuşmaya bildirilecek en fazla dosya */
const WRITTEN_NOTE_MAX = 50;

/**
 * Konuşma bırakılıp yenisi açılınca (bağlam doldu, kayıp/bozuk konuşma) yeni konuşmanın
 * görevine eklenen not: önceki konuşmada yazılan dosyalar diskte, model bunu bilmeden
 * baştan başlarsa aynı değişikliği ikinci kez uygular ya da üzerine yazar.
 */
function writtenNote(session: SessionHolder, cwd: string): { text: string; files: number } | undefined {
  const files = [...(session.written ?? new Map<string, number>()).keys()].filter(
    (f) => !session.blockedWrites?.has(f),
  );
  if (!files.length) return undefined;
  const shown = files.slice(0, WRITTEN_NOTE_MAX).map((f) => {
    const rel = path.relative(cwd, f);
    return `- ${rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : f}`;
  });
  if (files.length > WRITTEN_NOTE_MAX) shown.push(`- … ve ${files.length - WRITTEN_NOTE_MAX} dosya daha`);
  const text =
    "# Not: bu görevin bir kısmı önceki konuşmada yapıldı\n" +
    "Bu görev üzerinde çalıştığın önceki konuşma kapatıldı (bağlam doldu ya da sunucu o konuşmayı " +
    "sürdüremedi); bu yeni bir konuşma ve o konuşmayı hatırlamıyorsun. O konuşmada şu dosyalara " +
    "yazdın ya da onları düzenledin — değişiklikler diskte duruyor:\n" +
    shown.join("\n") +
    "\nÖnce bu dosyaların şimdiki halini oku; yapılmış olanı tekrarlama, üzerine yazma. Görevin " +
    "kalanını tamamla. Çıktında yaptığın değişiklikleri sayarken bu dosyaları da say.";
  return { text, files: files.length };
}

/** Eklenti bağlantı durumlarının ekrandaki adı */
const MCP_STATUS_NAMES: Record<string, string> = {
  connected: "bağlandı",
  failed: "bağlanamadı",
  "needs-auth": "kimlik doğrulama istiyor",
  pending: "bağlanıyor (yanıt yok)",
  disabled: "kapalı",
};

/**
 * Eklentilerin bağlantı durumunu bildirir. İlk mesajda (init) sunucular çoğunlukla
 * "pending" gelir — araçlar ertelenmiş yüklenir — bu yüzden durum, sonuç netleşene
 * kadar (en fazla ~30 sn) SDK'ye sorulur. Ajanın akışını bekletmez.
 */
async function reportMcpStatus(
  iterator: { mcpServerStatus(): Promise<McpServerStatus[]> },
  agentKey: string,
  bus: EventBus,
  isDone: () => boolean,
): Promise<void> {
  let list: McpServerStatus[] = [];
  for (let i = 0; i < 30 && !isDone(); i++) {
    try {
      list = await iterator.mcpServerStatus();
    } catch {
      return; // sorgu kapandı (ajan bitti/iptal) — bildirecek bir şey yok
    }
    if (!list.some((s) => s.status === "pending")) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (list.length === 0) return;
  const servers = toLights(list);
  mcpStatus.update(servers, "ajan"); // paneldeki durum ışığı
  const sorunlu = servers.some((s) => s.status !== "connected");
  console.log(
    `  ${sorunlu ? "⚠" : "🔌"} eklentiler — ` +
      servers
        .map(
          (s) =>
            `${s.name}: ${MCP_STATUS_NAMES[s.status] ?? s.status}` +
            `${s.tools !== undefined ? ` (${s.tools} araç)` : ""}${s.error ? ` (${s.error})` : ""}`,
        )
        .join(" · "),
  );
  // Araç listesi olaya konmaz (her ajan koşusunda kayda yazılırdı) — panel /mcp-status'tan alır
  bus.emit({ type: "mcp_status", agent: agentKey, servers: servers.map(({ toolList: _, version: __, ...s }) => s) });
}

/**
 * Onarım turu prompt'u. Claude Code (CLI 2.1.x), model StructuredOutput aracını
 * çağırmadan düz metinle bitirirse onu YALNIZCA BİR KEZ dürtüyor; model ikinci
 * kez de metin yazarsa tur `success` ile ama structured_output OLMADAN kapanıyor
 * (MAX_STRUCTURED_OUTPUT_RETRIES bu hali kapsamıyor — o, aracın geçersiz girdiyle
 * çağrılması içindir). Sahte API ile yeniden üretildi (2026-10-07). Yerel
 * modellerde, özellikle bağlantı kopup oturum resume edildikten sonra görülüyor.
 * Bağlam oturumda zaten var; modelden yalnızca sonucu şemayla vermesi istenir.
 */
const REPAIR_PROMPT =
  "Yapılandırılmış çıktın alınamadı (StructuredOutput aracı çağrılmadı). " +
  "İşi baştan yapma, yeni araç çağırma: şimdiye kadarki çalışmana dayanarak " +
  "sonucunu ŞİMDİ StructuredOutput aracıyla, şemaya uygun olarak ver.";

/** İki koşunun ölçümünü toplar — onarım turunun maliyeti de ajana yazılsın */
function mergeMetrics(a: AgentMetrics | undefined, b: AgentMetrics | undefined): AgentMetrics | undefined {
  if (!a || !b) return a ?? b;
  const perModel = new Map<string, { model: string; inputTokens: number; outputTokens: number }>();
  for (const p of [...a.perModel, ...b.perModel]) {
    const cur = perModel.get(p.model) ?? { model: p.model, inputTokens: 0, outputTokens: 0 };
    cur.inputTokens += p.inputTokens;
    cur.outputTokens += p.outputTokens;
    perModel.set(p.model, cur);
  }
  return {
    durationMs: a.durationMs + b.durationMs,
    apiDurationMs: a.apiDurationMs + b.apiDurationMs,
    turns: a.turns + b.turns,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    costUsd: a.costUsd + b.costUsd,
    perModel: [...perModel.values()],
  };
}

/** runAgent'ın isteğe bağlı ayarları */
export interface RunAgentOptions {
  /** Verilirse Write/Edit/MultiEdit/NotebookEdit bu dizin DIŞINA engellenir
   *  (fanout kopyası kendi reposunda kalsın — kardeş kopyalar aynı anda çalışıyor).
   *  Verilmezse kapsam ajanın çalışma dizini (hedef dizin) */
  writeScope?: string;
  /** Sürdürülen konuşmanın (resume) bilinen boyutu, token — eşiği geçmişse ajan
   *  çalışmadan önce konuşma özetlenir */
  contextTokens?: number;
  /** Sürdürülen konuşma bırakılıp yenisi açılırsa (kaydı kayıp, bozuk, bağlam doldu)
   *  yeni konuşmanın başına konacak önceki görevler özeti — oturumun kendi koşu
   *  kayıtlarından; Analist oturumdaki eski işleri tamamen unutmasın */
  recap?: () => string | undefined;
  /** Konuşma kimliği öğrenilince (ilk mesajda) çağrılır — servis iş ortasında
   *  durdurulsa da oturum bu konuşmadan sürsün diye hemen kaydedilir */
  onSession?: (id: string) => void;
}

/**
 * Altyapı dışı hata (400, 500, tanınmayan) ajan arada hiç ilerlemeden bu kadar kez
 * üst üste gelirse konuşma bozuk sayılır ve yenisi açılır. Sorunlu proxy'de görüldüğü
 * gibi: geçmişteki bir mesajı (görsel, düşünme bloğu…) çeviremeyen sunucu aynı
 * konuşmanın HER sürdürülüşünü reddeder; eskiden 5 denemede koşu düşüyor, oturumun
 * sonraki görevleri de aynı konuşmayla açılıp yine düşüyordu.
 */
const SUSPECT_SWITCH = 2;

/** Ajanın ortam değişkenleri: canlı ayarlar + modelin gerçek bağlam penceresi */
function agentEnv(cfg: ProviderConfig, info: ContextInfo | undefined): Record<string, string> | undefined {
  const live = withLiveResilience(cfg);
  return buildAgentEnv(info ? { ...live, limits: { ...live.limits, contextTokens: info.window } } : live);
}

/** Özetleme denemesinin sonucu */
interface CompactResult {
  ok: boolean;
  pre?: number;
  post?: number;
  error?: string;
  /** Özetleme isteği sunucu hatasıyla düştüyse hatanın türü (yalnızca geçiciler yeniden
   *  denenir); "özetlenecek mesaj yok" gibi hallerde yok */
  failure?: ClassifiedError;
}

/**
 * Konuşmayı özetler: aynı oturuma Claude Code'un /compact komutu gönderilir —
 * model tek istekte konuşmanın özetini yazar, oturum özet + son kısımla sürer.
 * Sahte API ile doğrulandı (50.002 → 675 token; sonraki görev aynı oturumdan,
 * kısalmış konuşmayla devam etti). Tek mesajlık konuşmada Claude Code "Not enough
 * messages to compact" deyip bir şey yapmaz.
 *
 * DİKKAT — başarısız özetleme HATA OLARAK GELMEZ (sahte proxy ile ölçüldü, CLI
 * 2.1.201): sonuç `success` + `is_error:false`, metni "Error during compaction:
 * API Error: 503 …"; asıl bilgi `system/status` mesajında `compact_result:"failed"`
 * + `compact_error`. Eskiden bu "özetleme yapılmadı" sayılıyordu → 503 yüzünden
 * Analist'in konuşması çöpe gidiyordu.
 */
async function compactSession(
  agent: AgentDefinition,
  sessionId: string,
  cwd: string,
  cfg: ProviderConfig,
  abortController: AbortController,
  knownInfo?: ContextInfo,
): Promise<CompactResult> {
  // Ajanın kendi istekleriyle AYNI model, pencere ve akıl yürütme ayarı — özetleme de
  // aynı model sunucusuna gidiyor. Eskiden effort/thinking verilmiyordu: akıl yürütme
  // "kapalı" iken özetleme isteği yine thinking:adaptive ile gidiyordu (sahte API ile ölçüldü)
  const model = agent.config.model ?? cfg.model;
  const info = contextInfo(model, withLiveResilience(cfg)) ?? knownInfo;
  const env = agentEnv(cfg, info);
  const effort = agent.config.effort ?? cfg.effort;
  const ac = new AbortController();
  const relay = () => ac.abort();
  abortController.signal.addEventListener("abort", relay, { once: true });
  let pre: number | undefined;
  let post: number | undefined;
  let error: string | undefined;
  /** Hata sunucudan mı geldi (yeniden denenebilir) */
  let apiFailed = false;
  let apiError: string | undefined;
  let text = "";
  try {
    const q = query({
      prompt: "/compact",
      options: {
        cwd,
        resume: sessionId,
        abortController: ac,
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: withUserPrompt(agent.systemPrompt, cfg.userPrompt),
        },
        allowedTools: [],
        permissionMode: "acceptEdits",
        strictMcpConfig: true,
        ...(env ? { env } : {}),
        ...(model ? { model } : {}),
        ...(effort === "off" ? { thinking: { type: "disabled" as const } } : effort ? { effort } : {}),
      },
    });
    for await (const m of q) {
      if (m.type === "system" && m.subtype === "compact_boundary") {
        pre = m.compact_metadata.pre_tokens;
        post = m.compact_metadata.post_tokens;
      } else if (m.type === "system" && m.subtype === "status") {
        const s = m as { compact_result?: string; compact_error?: string };
        if (s.compact_result === "failed") {
          error = s.compact_error || "özetleme isteği başarısız";
          apiFailed = true;
        }
      } else if (m.type === "assistant" && m.error) {
        apiError = m.error;
      } else if (m.type === "result") {
        if (m.subtype !== "success") error = "errors" in m && m.errors?.length ? m.errors.join("; ") : m.subtype;
        else if (m.is_error) error = m.result;
        else text = m.result;
        if (error) apiFailed = true;
      }
    }
  } catch (e) {
    if (abortController.signal.aborted) throw new RunCancelledError();
    error = e instanceof Error ? e.message : String(e);
    apiFailed = true;
  } finally {
    abortController.signal.removeEventListener("abort", relay);
  }
  if (abortController.signal.aborted) throw new RunCancelledError();
  if (!error && pre === undefined) {
    if (/^Error during compaction/i.test(text)) {
      error = text; // eski/farklı sürüm durum mesajını vermezse metinden
      apiFailed = true;
    } else {
      error = /Not enough messages/i.test(text) ? "özetlenecek yeterli mesaj yok" : "özetleme yapılmadı";
    }
  }
  const ok = !error;
  return { ok, pre, post, error, ...(!ok && apiFailed ? { failure: classifyError(new Error(error), apiError) } : {}) };
}

/**
 * Özetlemeyi model sunucusu hatalarına karşı yeniden dener — sorunlu proxy'de en
 * çok düşen istek bu (konuşmanın tamamını okuyan uzun istek) ve düşerse Analist'in
 * konuşması bırakılıyordu. Altyapı hatası (503, zaman aşımı, kopma) bekleyerek ajanla
 * aynı kuralla (sınırsız, canlı ayar) denenir; isteğe özgü görünen hata (500, 400,
 * tanınmayan) SUSPECT_SWITCH kez tekrarlarsa, bağlam/kayıt hatası hemen pes edilir.
 */
async function compactWithRetry(
  agent: AgentDefinition,
  sessionId: string,
  cwd: string,
  cfg: ProviderConfig,
  bus: EventBus,
  abortController: AbortController,
  reason: "esik" | "is" | "dolu",
  tokens: number | undefined,
  knownInfo?: ContextInfo,
): Promise<CompactResult> {
  const info = contextInfo(agent.config.model ?? cfg.model, withLiveResilience(cfg)) ?? knownInfo;
  console.log(
    `  📦 ${agent.name}: konuşma özetleniyor (${reason === "esik" ? "eşik aşıldı" : reason === "is" ? "iş ortasında eşik aşıldı" : "bağlam doldu"})…`,
  );
  bus.emit({ type: "context_compacting", agent: agent.key, tokens: tokens ?? 0, limit: info?.limit, reason });
  let step = 0;
  let suspect = 0;
  for (let attempt = 1; ; attempt++) {
    const r = await compactSession(agent, sessionId, cwd, cfg, abortController, info);
    const f = r.failure;
    const s = retrySettings(cfg.retry);
    const giveUp =
      r.ok ||
      !f ||
      f.kind === "context_full" ||
      f.kind === "lost_session" ||
      f.kind === "settings" ||
      (!f.infra && ++suspect >= SUSPECT_SWITCH) ||
      !s.enabled ||
      (s.maxAttempts > 0 && attempt >= s.maxAttempts);
    if (giveUp) {
      console.log(
        r.ok
          ? `  📦 ${agent.name}: konuşma özetlendi (${r.pre ?? "?"} → ${r.post ?? "?"} jeton)`
          : `  ⚠ ${agent.name}: konuşma özetlenemedi (${r.error})`,
      );
      return r;
    }
    const delay = backoffDelay(step++, s);
    console.warn(
      `  🔌 ${agent.name}: özetleme — ${f.reason}, ${(delay / 1000).toFixed(1)}sn sonra yeniden [${(r.error ?? "").slice(0, 200)}]`,
    );
    bus.emit({
      type: "agent_retrying",
      agent: agent.key,
      attempt,
      maxAttempts: s.maxAttempts,
      error: r.error ?? "",
      reason: f.reason,
      kind: f.kind,
      delayMs: delay,
      resumed: true,
      continued: false,
      note: "özetleme yeniden denenecek",
    });
    await abortableSleep(delay, abortController.signal);
  }
}

/**
 * Dosya yazan araçları bir dizinle sınırlayan PreToolUse hook'u. Yol cwd'ye göre
 * çözülür; kapsam dışıysa araç engellenir, gerekçe modele döner (ajan durmaz, başka
 * yoldan devam eder) ve kullanıcıya `write_blocked` olayıyla gösterilir.
 * Her ajan en azından hedef dizinle sınırlıdır; fanout kopyası kendi mıntıkasıyla.
 */
function writeScopeHook(
  scope: string,
  cwd: string,
  info: { agent: string; bus: EventBus; repo: boolean; session?: SessionHolder },
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const root = path.resolve(scope);
  return {
    PreToolUse: [
      {
        matcher: "Write|Edit|MultiEdit|NotebookEdit",
        hooks: [
          async (input) => {
            try {
              const i = input as { tool_name?: string; tool_input?: Record<string, unknown> };
              const ti = i.tool_input ?? {};
              const target = ti.file_path ?? ti.notebook_path;
              if (typeof target !== "string" || !target) return { continue: true };
              const full = path.resolve(cwd, target);
              const rel = path.relative(root, full);
              if (!rel.startsWith("..") && !path.isAbsolute(rel)) return { continue: true };
              (info.session && (info.session.blockedWrites ??= new Set()))?.add(full);
              info.bus.emit({
                type: "write_blocked",
                agent: info.agent,
                tool: i.tool_name ?? "",
                file: full,
                scope: root,
                repo: info.repo,
              });
              console.log(
                `\n🚫 ${info.agent}: ${full} ${info.repo ? "mıntıkası" : "hedef dizin"} dışında — yazma engellendi`,
              );
              return {
                decision: "block",
                reason: info.repo
                  ? `Bu kopyanın yazma kapsamı yalnızca "${root}". "${target}" kapsam dışı — ` +
                    `o repo başka bir geliştiriciye atandı, dokunma. Gerekiyorsa deviations'a yaz.`
                  : `Yazma kapsamı yalnızca hedef dizin "${root}". "${target}" bu dizinin dışında — ` +
                    `oraya yazamazsın. Değişikliği hedef dizin içinde yap; gerekmiyorsa bu adımı atla ` +
                    `ve gerekçesini çıktında belirt.`,
              };
            } catch {
              // Kapının kendi hatası ajanı düşürmesin
              return { continue: true };
            }
          },
        ],
      },
    ],
  };
}

/** Beklerken iptal edilebilen uyku: süre dolarsa döner, Durdur'a basılırsa RunCancelledError atar */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new RunCancelledError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RunCancelledError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function executeQuery(
  agent: AgentDefinition,
  prompt: string,
  cwd: string,
  cfg: ProviderConfig,
  bus: EventBus,
  useSchema: boolean,
  abortController: AbortController,
  session: SessionHolder,
  opts: RunAgentOptions,
): Promise<AgentRunResult | typeof SCHEMA_FAILED> {
  const resume = session.id;
  const model = agent.config.model ?? cfg.model;
  // Modelin bağlam penceresi (model listesinden ya da Ayarlar'dan) — göstergeye ve Claude Code'a.
  // Yeniden denemede liste o an alınamamışsa önceki denemede bilinen değer kullanılır
  const ctxInfo = contextInfo(model, withLiveResilience(cfg)) ?? session.ctxInfo;
  if (ctxInfo) session.ctxInfo = ctxInfo;
  else void refreshModelContext(cfg.modelsUrl, cfg.apiKey, model); // bilinmiyor: sıradaki deneme için tazele
  // Zaman aşımı / iç deneme sayısı Ayarlar'dan canlı değişebilir — her denemede güncel değer
  const env = agentEnv(cfg, ctxInfo);
  const effort = agent.config.effort ?? cfg.effort;
  // Hedef dizinin alt klasörlerindeki beceriler (Claude Code yalnızca kökteki .claude/skills'i
  // buluyor). Ajan dosyayı Read ile okuyacağı için Read aracı olmayan ajana yazılmaz;
  // dağıtım kopyası yalnızca kendi mıntıkasındakileri görür
  const dirSkills = agent.config.tools.includes("Read")
    ? dirSkillsFor(cwd, { scope: opts.writeScope, off: cfg.disabledSkills })
    : [];
  // İş ortasında özetleme eşiği (jeton): konuşma bunu geçince, o an çalışan araç bitip
  // sonucu kayda yazıldıktan sonra tur kesilir, konuşma özetlenip sürdürülür — sunucu
  // "bağlam doldu" demeden, özetleme isteği de henüz sığarken. 0 = kapalı
  const midPercent = compactPercent(withLiveResilience(cfg));
  const midLimit = ctxInfo && midPercent > 0 && !session.midCompactOff ? (ctxInfo.limit * midPercent) / 100 : 0;
  let midPending = false; // eşik geçildi, araç sonucunu bekliyoruz
  let midRequested = false; // tur kesildi
  let hooks = buildHooks(agent.config.hooks, cwd);
  {
    // Config hook'larına ek olarak yazma kapsamı kapısı (ikisi de çalışır): fanout kopyası
    // kendi mıntıkasıyla, diğer ajanlar hedef dizinle sınırlı — dışarı yazma girişimi
    // ajanı düşürmez, engellenip kullanıcıya gösterilir
    const scope = writeScopeHook(opts.writeScope ?? cwd, cwd, {
      agent: agent.key,
      bus,
      repo: !!opts.writeScope,
      session,
    });
    hooks = { ...hooks, PreToolUse: [...(hooks?.PreToolUse ?? []), ...scope.PreToolUse!] };
  }
  const result: QueryResult = { text: "" };
  // Aç/Kapat sayfasında kapatılan MCP sunucuları başlatılmaz, araçları da listeden çıkar
  const mcpServers = activeMcpServers(cfg);
  const offMcp = disabledMcpServers(cfg);

  // Eklenti durumu arka planda sorulurken sorgu biterse sormayı bıraksın
  let queryDone = false;

  // Bu denemeye özel durdurucu: kullanıcının Durdur'u buna aktarılır, akış takılma
  // bekçisi de yalnızca bunu keser (koşunun kendi durdurucusu sağlam kalır —
  // takılma iptal sayılmasın, yeniden denensin)
  const attemptAc = new AbortController();
  const relayAbort = () => attemptAc.abort();
  if (abortController.signal.aborted) attemptAc.abort();
  else abortController.signal.addEventListener("abort", relayAbort, { once: true });

  // Akış takılma bekçisi: yalnızca model yanıtı akarken (message_start → message_stop
  // arası) kurulur. İlk baytı bekleme (sunucu kuyruğu) ve araç çalışması kapsam
  // dışı — onları Claude Code'un kendi istek zaman aşımı (apiTimeoutMs) sınırlar.
  // 5 dk ve üstü Claude Code'un kendi bekçisine bırakılır (bkz. CLI_STALL_MIN_MS) —
  // o süreci kapatmadan yanıtı akışsız tamamlıyor, bizimki ancak daha kısa süre için.
  const ownStall = (ms: number) => ms > 0 && ms < CLI_STALL_MIN_MS;
  const watch = ownStall(retrySettings(cfg.retry).stallTimeoutMs);
  let streaming = false;
  let lastActivity = Date.now();
  let stalledMs = 0;
  const watchdog = watch
    ? setInterval(() => {
        const limit = retrySettings(cfg.retry).stallTimeoutMs; // canlı ayar
        if (!streaming || !ownStall(limit) || stalledMs) return;
        if (Date.now() - lastActivity >= limit) {
          stalledMs = limit;
          attemptAc.abort();
        }
      }, 1000)
    : undefined;
  watchdog?.unref?.();

  let iterator;
  try {
    iterator = query({
      prompt,
      options: {
        cwd,
        // Kullanıcı iptali (ve takılma bekçisi): abort edilince SDK alttaki Claude Code sürecini öldürür
        abortController: attemptAc,
        // Yanıt parça parça gelsin — takılma bekçisi akışın sürdüğünü buradan anlar
        ...(watch ? { includePartialMessages: true } : {}),
        // Verilirse önceki oturumu sürdürür (yeni session açmak yerine)
        ...(resume ? { resume } : {}),
        // Claude Code'un varsayılan system prompt'u korunur, md içeriği eklenir —
        // böylece araç kullanımı davranışı bozulmaz.
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: withUserPrompt(withDirSkills(agent.systemPrompt, dirSkills), cfg.userPrompt),
        },
        allowedTools: agent.config.tools.filter((t) => !isOffMcpTool(t, offMcp)),
        permissionMode: "acceptEdits",
        ...(useSchema && agent.outputSchema
          ? { outputFormat: { type: "json_schema" as const, schema: agent.outputSchema } }
          : {}),
        ...(mcpServers ? { mcpServers: mcpServers as Record<string, McpServerConfig> } : {}),
        // Yalnızca config'teki eklentiler: makinedeki kullanıcı ayarı (~/.claude.json),
        // hedef projenin .mcp.json'u ve eklenti paketleri yok sayılır. Bu olmadan ajan
        // onlara da bağlanıyordu (sahte eklentilerle doğrulandı) — Aç/Kapat'ta kapatılan
        // bir eklenti de aynı adla başka yerde tanımlıysa yine açılırdı.
        strictMcpConfig: true,
        ...(hooks ? { hooks } : {}),
        ...(env ? { env } : {}),
        ...(model ? { model } : {}),
        // Akıl yürütme derinliği — ajan düğümündeki ayar oturum/genel ayarı ezer.
        // "off": düşünme kapalı (istekte thinking alanı hiç gitmez)
        ...(effort === "off" ? { thinking: { type: "disabled" as const } } : effort ? { effort } : {}),
      },
    });
    for await (const message of iterator) {
      lastActivity = Date.now();
      if (message.type === "stream_event") {
        const t = (message.event as { type?: string }).type;
        if (t === "message_start") streaming = true;
        else if (t === "message_stop") streaming = false;
        continue;
      }
      if (message.type === "system" && message.subtype === "status") {
        streaming = false; // yeni istek başlıyor — ilk bayt beklemesi bekçinin dışında
      } else if (message.type === "system" && message.subtype === "api_retry") {
        // Claude Code isteği kendi içinde yeniden deniyor (503, zaman aşımı, kopma…)
        streaming = false;
        const reason = apiErrorReason(message.error_status, message.error);
        console.warn(
          `  ⏳ ${agent.name}: ${reason} — model sunucusu yeniden deneniyor (${message.attempt}/${message.max_retries})`,
        );
        bus.emit({
          type: "api_retry",
          agent: agent.key,
          attempt: message.attempt,
          maxRetries: message.max_retries,
          delayMs: Math.round(message.retry_delay_ms),
          reason,
        });
      } else if (message.type === "system" && message.subtype === "init") {
        // Oturum kimliği daha ilk mesajda gelir — bağlantı ortada kopsa bile
        // elimizde kalsın ki yeniden deneme baştan değil resume ile yapılabilsin
        if (session.id !== message.session_id) opts.onSession?.(message.session_id);
        session.id = message.session_id;
        if (mcpServers && !session.mcpReported) {
          session.mcpReported = true;
          void reportMcpStatus(iterator, agent.key, bus, () => queryDone);
        }
      } else if (message.type === "assistant") {
        // Claude Code'un ürettiği hata mesajı ("API Error: 503 …") ajanın sözü değil —
        // sohbete yazılmaz, hata kodu sınıflandırma için saklanır
        if (message.error) {
          session.apiError = message.error;
          // Yanıt sınırı: Claude Code modele devam ettirmeyi dener ama şemalı çıktı yarıda
          // kalmış olabilir — sessizce geçilmesin, panelde ve kartta görünsün
          if (message.error === "max_output_tokens") {
            const metin = (message.message.content as Array<{ type: string; text?: string }>)
              .map((b) => (b.type === "text" ? (b.text ?? "") : ""))
              .join(" ");
            const sayi = Number(/exceeded the (\d+) output token maximum/.exec(metin)?.[1]);
            const limit = sayi > 0 ? sayi : (cfg.limits?.maxOutputTokens ?? DEFAULT_OUTPUT_RESERVE);
            console.warn(`  ✂ ${agent.name}: yanıt sınırına (${limit} jeton) takıldı, Claude Code devam ettiremedi`);
            bus.emit({ type: "output_limit", agent: agent.key, limit, exhausted: true });
          }
          continue;
        }
        session.progressed = true;
        // Konuşmanın boyutu: bu yanıtın girdi+çıktısı (alt ajan mesajları ana konuşmaya girmez)
        const tokens = message.parent_tool_use_id ? undefined : tokensOfUsage(message.message.usage);
        if (tokens && tokens !== session.contextTokens) {
          session.contextTokens = tokens;
          bus.emit({ type: "context_usage", agent: agent.key, tokens, window: ctxInfo?.window, limit: ctxInfo?.limit });
        }
        // Eşik geçildi ve model araç kullanıyor (iş sürüyor): araç bitince turu kes.
        // Şema çıktısı (StructuredOutput) ya da araçsız yanıt = iş bitiyor, kesilmez
        if (midLimit && !midRequested && tokens && tokens >= midLimit) {
          const blocks = message.message.content as Array<{ type: string; name?: string }>;
          const working = blocks.some((b) => b.type === "tool_use" && !/StructuredOutput/i.test(b.name ?? ""));
          midPending = working;
        }
        for (const block of message.message.content) {
          if (block.type === "text" && block.text.trim()) {
            console.log(block.text);
            if (!message.parent_tool_use_id) (session.texts ??= []).push(block.text);
            bus.emit({ type: "agent_text", agent: agent.key, text: block.text });
          } else if (block.type === "tool_use") {
            const detail = toolDetail(block.input);
            if (WRITE_TOOLS.has(block.name)) {
              const f = toolFacts(block.name, block.input).file;
              if (f) {
                const full = path.resolve(cwd, f);
                (session.written ??= new Map()).set(full, (session.written.get(full) ?? 0) + 1);
              }
            }
            console.log(`  🔧 ${block.name}${detail ? `: ${detail}` : ""}`);
            // Detaysız araç çağrıları loglanmaz — panelde gürültü yaratıyordu
            if (detail) {
              bus.emit({
                type: "tool_used",
                agent: agent.key,
                tool: block.name,
                detail,
                ...toolFacts(block.name, block.input),
              });
            }
          }
        }
      } else if (message.type === "user" && midPending && !midRequested && !message.parent_tool_use_id) {
        // Araç sonucu kayda geçti — sıradaki model isteğinden önce turu düzgünce kes
        midRequested = true;
        midPending = false;
        console.log(
          `  📦 ${agent.name}: bağlam eşiği geçti (${session.contextTokens} jeton) — tur kesiliyor, konuşma özetlenecek`,
        );
        void iterator.interrupt().catch(() => {});
      } else if (message.type === "result") {
        // Kurmay'ın kestiği tur: hata değil — özetlenip sürdürülecek
        if (midRequested && (message.subtype !== "success" || message.is_error)) {
          throw new MidCompactSignal(session.contextTokens ?? 0);
        }
        if (message.subtype === "success") {
          // Hata sonucu (CLI denemeleri tükendi): metin "API Error: …" — çıktı sayılmaz
          if (message.is_error) throw new Error(message.result || "model sunucusu hata döndürdü");
          result.text = message.result;
          result.fullText = fullTextOf(session.texts, message.result);
          result.sessionId = message.session_id;
          result.contextTokens = session.contextTokens;
          session.id = message.session_id;
          // SDK bu alanı her zaman gönderir; yine de eski sürümde patlamasın diye korumalı
          const modelUsage: Record<string, { inputTokens: number; outputTokens: number }> = message.modelUsage ?? {};
          result.metrics = {
            durationMs: message.duration_ms,
            apiDurationMs: message.duration_api_ms,
            turns: message.num_turns,
            inputTokens: message.usage.input_tokens,
            outputTokens: message.usage.output_tokens,
            cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
            costUsd: message.total_cost_usd,
            perModel: Object.entries(modelUsage).map(([model, u]) => ({
              model,
              inputTokens: u.inputTokens,
              outputTokens: u.outputTokens,
            })),
          };
          if (message.structured_output !== undefined) {
            result.structured = message.structured_output;
          }
        } else if (message.subtype === "error_max_structured_output_retries") {
          return SCHEMA_FAILED;
        } else {
          const detail = "errors" in message && message.errors?.length ? `: ${message.errors.join("; ")}` : "";
          throw new Error(`${agent.name} hata ile durdu: ${message.subtype}${detail}`);
        }
      }
    }
  } catch (err) {
    // Kullanıcı iptali (abort) → koşuyu temiz durdur; takılma → yeniden denensin
    if (abortController.signal.aborted) throw new RunCancelledError();
    if (stalledMs) throw new StallError(stalledMs);
    if (midRequested && !(err instanceof MidCompactSignal)) throw new MidCompactSignal(session.contextTokens ?? 0);
    throw err;
  } finally {
    queryDone = true;
    if (watchdog) clearInterval(watchdog);
    abortController.signal.removeEventListener("abort", relayAbort);
  }

  // Döngü hatasız bitse bile abort edildiyse iptal say
  if (abortController.signal.aborted) throw new RunCancelledError();
  if (stalledMs) throw new StallError(stalledMs);
  // Kesilen tur sonuç vermeden bittiyse özetle ve sürdür (iş bitmiş olabilir: sonuç geldiyse dön)
  if (midRequested && !result.sessionId) throw new MidCompactSignal(session.contextTokens ?? 0);
  return result;
}

/** Konuşma kaydında bu metnin kullanıcı mesajı olarak kaç kez geçtiği; okunamazsa undefined */
async function countPrompt(sessionId: string, cwd: string, prompt: string): Promise<number | undefined> {
  try {
    let msgs = await getSessionMessages(sessionId, { dir: cwd });
    // Dizin eşleşmezse (yol yazımı farkı) tüm projelerde ara — oturum kimliği tekil
    if (msgs.length === 0) msgs = await getSessionMessages(sessionId);
    if (msgs.length === 0) return 0;
    const want = prompt.trim();
    let n = 0;
    for (const m of msgs) {
      if (m.type !== "user") continue;
      const content = (m.message as { content?: unknown } | undefined)?.content;
      if (typeof content === "string") {
        if (content.trim() === want) n++;
      } else if (Array.isArray(content)) {
        if (content.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim() === want)) n++;
      }
    }
    return n;
  } catch {
    return undefined;
  }
}

/**
 * Sürdürülemeyen konuşmanın kaydını tüm proje klasörlerinde arar ve sonucu olay
 * olarak yazar. Claude Code konuşmaları çalışma dizinine göre saklar
 * (~/.claude/projects/<dizin>/<kimlik>.jsonl); başka dizinde ya da başka
 * kullanıcıda/konteynerde açılmış konuşma burada bulunamaz.
 */
async function reportLostSession(
  agent: AgentDefinition,
  sessionId: string,
  cwd: string,
  bus: EventBus,
  recap: boolean,
): Promise<void> {
  let foundDir: string | undefined;
  let searchError: string | undefined;
  try {
    foundDir = (await getSessionInfo(sessionId))?.cwd;
  } catch (e) {
    searchError = e instanceof Error ? e.message : String(e); // aranamadı — sebebi de yazılsın
  }
  // Claude Code konuşmaları buraya yazar — kullanıcı "dosya nerede olmalıydı" diye bakabilsin
  const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
  console.warn(
    `  ⚠ ${agent.name}: önceki konuşma (${sessionId}) ` +
      (foundDir
        ? `başka klasörde kayıtlı: ${foundDir} (bu koşunun dizini: ${cwd})`
        : `bulunamadı (aranan yer: ${projectsDir})`) +
      (searchError ? ` [arama hatası: ${searchError}]` : "") +
      ` — yeni konuşmayla başlanıyor${recap ? ", önceki görevlerin özeti verildi" : ""}`,
  );
  bus.emit({
    type: "session_lost",
    agent: agent.key,
    sessionId,
    cwd,
    projectsDir,
    ...(foundDir ? { foundDir } : {}),
    ...(searchError ? { searchError } : {}),
    ...(recap ? { recap } : {}),
  });
}

/**
 * Konuşmada yanıt sınırında kesilmiş (stop_reason "max_tokens") model yanıtı sayısı.
 * Claude Code bu durumda modeli kendisi sürdürüp SDK'ye haber vermediği için (ölçüldü)
 * sınıra takılma yalnızca kayıttan anlaşılır. Okunamazsa undefined.
 */
async function countOutputLimits(sessionId: string, cwd: string): Promise<number | undefined> {
  try {
    let msgs = await getSessionMessages(sessionId, { dir: cwd });
    if (msgs.length === 0) msgs = await getSessionMessages(sessionId);
    return msgs.filter(
      (m) =>
        m.type === "assistant" && (m.message as { stop_reason?: unknown } | undefined)?.stop_reason === "max_tokens",
    ).length;
  } catch {
    return undefined;
  }
}

/** Konuşma kaydı var mı (en az bir mesaj); okunamazsa undefined */
async function sessionExists(sessionId: string, cwd: string): Promise<boolean | undefined> {
  try {
    if ((await getSessionMessages(sessionId, { dir: cwd, limit: 1 })).length > 0) return true;
    return (await getSessionMessages(sessionId, { limit: 1 })).length > 0;
  } catch {
    return undefined;
  }
}

/**
 * executeQuery'yi model sunucusu hatalarına karşı sarar (bkz. src/resilience.ts).
 * Kullanıcı iptali DIŞINDAKİ her hatada artan (rastgele dağıtılmış) beklemeyle
 * yeniden dener; oturum kimliği yakalanmışsa aynı oturum resume ile sürdürülür,
 * ajan baştan başlamaz. Görev konuşma kaydına zaten yazıldıysa (istek gitmeden
 * önce yazılıyor) görev TEKRAR gönderilmez, kısa bir devam mesajı gider.
 *
 * Varsayılan sınırsızdır: "bağlantı gelene kadar bekle, ben durdurana kadar
 * akış durmasın". Kalıcı görünen hatalar (yetki, model yok, istek reddedildi)
 * üst üste sınırlıdır — yanlış model adı sonsuza kadar denenmesin. Her deneme
 * Türkçe sebebiyle olay akışına yazılır, panelde görünür. Ayarlar canlıdır:
 * bekleme sırasında Ayarlar'dan değişen değer bir sonraki denemede geçerli.
 */
async function executeWithRetry(
  agent: AgentDefinition,
  prompt: string,
  cwd: string,
  cfg: ProviderConfig,
  bus: EventBus,
  useSchema: boolean,
  abortController: AbortController,
  session: SessionHolder,
  opts: RunAgentOptions,
): Promise<AgentRunResult | typeof SCHEMA_FAILED> {
  // Sürdürülen önceki konuşma (yoksa ajan yeni konuşmayla başlar)
  const base = session.id;
  // Kendi açtığımız konuşma kayda hiç geçmezse dönülecek konuşma — bilinçli olarak
  // bırakılınca (kayıp, bozuk, bağlam doldu) yok
  let origin = base;
  // Konuşmadaki görev mesajı: yeni konuşma önceki görevler özetiyle açılırsa ikisi birlikte
  let taskText = prompt;
  // Görev bu denemelerden önce konuşmada kaç kez geçiyordu — sonradan artmışsa
  // görev kayda yazılmış demektir. İlk denemeden ÖNCE okunmalı; yalnızca önceki
  // konuşma sürdürülürken gerekir, yeni konuşmada 0'dır.
  let before = base ? await countPrompt(base, cwd, prompt) : 0;
  let attempt = 0; // toplam başarısız deneme
  let permanentRun = 0; // üst üste kalıcı hata
  let step = 0; // bekleme basamağı (ilerleme olunca sıfırlanır)
  let contextFull = 0; // üst üste "bağlam doldu"
  let suspect = 0; // ilerlemeden üst üste altyapı dışı hata (bozuk konuşma şüphesi)
  let switched = false; // bu ilerlemesiz seride konuşma zaten yenilendi — tekrar yenileme
  let attemptPrompt = prompt;

  /** Konuşmayı bırakıp yenisini aç; varsa önceki görevler özeti başa, bu koşuda yazılan
   *  dosyaların notu sona konur. Dönen metin panelde deneme satırına eklenir */
  const freshConversation = (): { note: string; recap: boolean } => {
    session.id = undefined;
    session.contextTokens = undefined;
    origin = undefined;
    before = 0;
    switched = true;
    const recap = base ? opts.recap?.() : undefined;
    const written = writtenNote(session, cwd);
    taskText = [recap, prompt, written?.text].filter(Boolean).join("\n\n");
    attemptPrompt = taskText;
    return {
      recap: !!recap,
      note:
        (recap ? ", önceki görevlerin özeti verildi" : "") +
        (written ? `, önceki konuşmada yazdığı ${written.files} dosya kendisine bildirildi` : ""),
    };
  };

  while (true) {
    session.progressed = false;
    session.apiError = undefined;
    try {
      return await executeQuery(agent, attemptPrompt, cwd, cfg, bus, useSchema, abortController, session, opts);
    } catch (err) {
      // Kullanıcının Durdur'u tek çıkış kapısı — onu asla yutma
      if (err instanceof RunCancelledError) throw err;
      if (err instanceof MidCompactSignal && session.id) {
        // İş ortasında eşik geçti: özetle ve aynı konuşmadan kaldığı yerden sürdür.
        // Deneme/hata sayılmaz. Özetlenemezse ya da işe yaramazsa bu koşuda bir daha
        // denenmez — duvara çarparsa "bağlam doldu" kurtarması devrede
        const r = await compactWithRetry(
          agent,
          session.id,
          cwd,
          cfg,
          bus,
          abortController,
          "is",
          err.tokens,
          session.ctxInfo,
        );
        const lim = session.ctxInfo?.limit;
        const pct = compactPercent(withLiveResilience(cfg));
        if (!r.ok || !r.post || (lim && pct > 0 && r.post >= ((lim * pct) / 100) * 0.9)) session.midCompactOff = true;
        bus.emit({
          type: "context_compacted",
          agent: agent.key,
          ok: r.ok,
          pre: r.pre,
          post: r.post,
          error: r.error,
          ...(r.ok ? {} : { fallback: "devam" as const }),
        });
        if (r.ok && r.post) {
          session.contextTokens = r.post;
          bus.emit({
            type: "context_usage",
            agent: agent.key,
            tokens: r.post,
            window: session.ctxInfo?.window,
            limit: lim,
          });
        }
        // Görev konuşmada (özetin içinde) — tekrar gönderilmez, kaldığı yerden.
        // Özetlenemediyse konuşma olduğu gibi duruyor: yalnızca "devam et"
        attemptPrompt = r.ok ? MID_COMPACT_PROMPT : CONTINUE_PROMPT_SHORT;
        continue;
      }
      const s = retrySettings(cfg.retry); // canlı ayar
      const info = classifyError(err, session.apiError);
      attempt++;
      if (session.progressed) {
        // Ajan bu denemede ilerledi: kesinti yeni — beklemeyi baştan başlat
        step = 0;
        permanentRun = 0;
        contextFull = 0;
        suspect = 0;
        switched = false;
      }
      permanentRun = info.kind === "permanent" ? permanentRun + 1 : 0;
      if (info.kind === "permanent" || (info.kind === "transient" && !info.infra)) suspect++;
      const error = err instanceof Error ? err.message : String(err);
      if (info.kind === "settings")
        throw new Error(effortFailure(agent.config.effort ?? cfg.effort, info, error), { cause: err });
      if (!s.enabled || (s.maxAttempts > 0 && attempt >= s.maxAttempts)) throw err;

      // Sıradaki denemenin oturumu ve mesajı
      let note = "";
      let decided = false;
      if (session.id && !switched && suspect >= SUSPECT_SWITCH) {
        // Aynı konuşma ilerlemeden üst üste reddediliyor: geçmişinde sunucunun
        // işleyemediği bir şey var. Beklemek değiştirmez — yeni konuşmayla devam
        // (sınır sayacı da sıfırlanır: yeni konuşmanın kendi hakkı olsun)
        permanentRun = 0;
        suspect = 0;
        note = "konuşma sunucuya gönderilemiyor — yeni konuşmayla başlanacak" + freshConversation().note;
        decided = true;
      } else if (info.kind === "permanent" && s.permanentMaxAttempts > 0 && permanentRun >= s.permanentMaxAttempts) {
        throw new Error(`${error} — ${info.reason}: üst üste ${permanentRun} denemede düzelmedi, ayarları kontrol et`, {
          cause: err,
        });
      } else if (info.kind === "lost_session") {
        // Önceki konuşma kayboldu: nerede olduğunu (varsa) bul, panele sebebiyle yaz —
        // "neden hatırlamıyor" sorusu tahmine kalmasın
        const lostBase = !!base && session.id === base;
        // Sürdürülecek konuşma yok: kendi açtığımız konuşma kayda hiç geçmediyse
        // önceki konuşmaya, o da yoksa yeni konuşmaya dön — görev baştan gider
        if (origin && session.id !== origin) {
          session.id = origin;
          attemptPrompt = taskText;
          note = "önceki konuşmadan sürdürülecek";
        } else {
          const extra = freshConversation();
          note = "yeni konuşmayla başlanacak" + extra.note;
          if (lostBase) await reportLostSession(agent, base!, cwd, bus, extra.recap);
        }
        decided = true;
      } else if (info.kind === "context_full") {
        // Bağlam doldu: aynı konuşmayı tekrar göndermek hep aynı hatayı verir.
        // Önce özetle (kaldığı yerden devam), olmazsa ya da özetten sonra yine
        // dolarsa yeni konuşma. Yeni konuşma da sığmıyorsa yapacak bir şey yok.
        contextFull++;
        // Özet ve yeni konuşma denendi, model arada hiç ilerleyemedi → görev sığmıyor
        if (!session.id || contextFull >= 3) {
          throw new Error(
            `${error} — ${info.reason}: görev yeni bir konuşmaya da sığmadı (modelin bağlam penceresi küçük)`,
            { cause: err },
          );
        }
        let compacted = false;
        if (contextFull === 1) {
          const r = await compactWithRetry(
            agent,
            session.id,
            cwd,
            cfg,
            bus,
            abortController,
            "dolu",
            session.contextTokens,
            session.ctxInfo,
          );
          compacted = r.ok;
          if (r.ok) session.contextTokens = r.post;
          bus.emit({
            type: "context_compacted",
            agent: agent.key,
            ok: r.ok,
            pre: r.pre,
            post: r.post,
            error: r.error,
            ...(r.ok ? {} : { fallback: "yeni" as const }),
          });
        }
        if (!compacted) {
          note = "bağlam doldu — yeni konuşmayla başlanacak" + freshConversation().note;
          decided = true;
        }
      }
      if (!decided && session.id) {
        const now = await countPrompt(session.id, cwd, taskText);
        if (now === undefined || before === undefined) {
          attemptPrompt = taskText; // kayıt okunamadı — eski davranış: görevle sürdür
        } else if (now > before) {
          // Görev kayıtta — tekrar gönderme. Uzun açıklama bir kez yeter: önceki deneme
          // de devam mesajıydı ve model arada hiç yanıt veremediyse kısa olanı gider
          const sent = attemptPrompt === CONTINUE_PROMPT || attemptPrompt === CONTINUE_PROMPT_SHORT;
          attemptPrompt = sent && !session.progressed ? CONTINUE_PROMPT_SHORT : CONTINUE_PROMPT;
        } else if (session.id !== origin && (await sessionExists(session.id, cwd)) === false) {
          session.id = origin; // yeni konuşma kayda geçmemiş — baştan
          attemptPrompt = taskText;
        } else {
          attemptPrompt = taskText;
        }
      }

      // Kayıp konuşmada beklemek bir şey değiştirmez — hemen yeni konuşmayla dene
      const delay = info.kind === "lost_session" ? 0 : backoffDelay(step, s);
      if (info.kind !== "lost_session") step++;
      const continued = attemptPrompt === CONTINUE_PROMPT || attemptPrompt === CONTINUE_PROMPT_SHORT;
      const nasil =
        note || (!session.id ? "oturum baştan" : continued ? "kaldığı yerden devam" : "oturum sürdürülecek");
      const sn = delay < 10_000 ? (delay / 1000).toFixed(1) : String(Math.round(delay / 1000));
      console.warn(
        `\n🔌 ${agent.name}: ${info.reason} — ${sn}sn sonra ${attempt}. yeniden deneme (${nasil}) [${error.slice(0, 200)}]`,
      );
      bus.emit({
        type: "agent_retrying",
        agent: agent.key,
        attempt,
        maxAttempts: s.maxAttempts,
        error,
        reason: info.reason,
        kind: info.kind,
        delayMs: delay,
        resumed: !!session.id,
        continued,
        ...(note ? { note } : {}),
      });

      await abortableSleep(delay, abortController.signal);
    }
  }
}

/**
 * Bir ajanı Claude Agent SDK ile çalıştırır. Ajan, md dosyasındaki personayı
 * system prompt eki olarak alır ve yalnızca config'de izin verilen araçları
 * kullanabilir. outputSchema tanımlıysa SDK'nin yerleşik structured output'u
 * devreye girer; model şemaya uyan çıktıyı üretemezse (retry hakkı biterse)
 * akışı düşürmek yerine ajan bir kez ŞEMASIZ yeniden çalıştırılır — orkestratör
 * metin çıktıyla da ilerleyebilir (verdict için ayrıca metinden çıkarma yedeği var).
 */
export async function runAgent(
  agent: AgentDefinition,
  prompt: string,
  cwd: string,
  cfg: ProviderConfig,
  bus: EventBus,
  abortController: AbortController,
  resume?: string,
  opts: RunAgentOptions = {},
): Promise<AgentRunResult> {
  console.log(`\n━━━ ▶ ${agent.name} çalışıyor${resume ? " (oturum sürdürülüyor)" : ""} ━━━`);
  bus.emit({ type: "agent_started", agent: agent.key });
  // Bağlantı kopmalarını say — çıktı gelmezse kart "kaç kez koptu" yazabilsin
  let retries = 0;
  let outputLimit: { hits: number; limit: number } | undefined;
  const unsubscribe = bus.subscribe((e) => {
    if (e.type === "agent_retrying" && e.agent === agent.key) retries++;
    if (e.type === "output_limit" && e.agent === agent.key)
      outputLimit = { hits: (outputLimit?.hits ?? 0) + (e.hits ?? 1), limit: e.limit };
  });
  try {
    // Bağlam penceresi model listesinden — yalnızca henüz bilinmiyorsa çekilir, bir kez yeter
    await refreshModelContext(cfg.modelsUrl, cfg.apiKey, agent.config.model ?? cfg.model);
    if (resume && opts.contextTokens) {
      const had = resume;
      ({ resume, opts } = await compactIfNeeded(agent, cwd, cfg, bus, abortController, resume, opts));
      // Konuşma neredeyse dolu ve özetlenemedi → yeni konuşma; önceki görevler özetiyle açılsın
      const recap = had && !resume ? opts.recap?.() : undefined;
      if (recap) prompt = `${recap}\n\n${prompt}`;
    }
    return await runAgentInner(
      agent,
      prompt,
      cwd,
      cfg,
      bus,
      abortController,
      resume,
      opts,
      () => retries,
      () => outputLimit,
    );
  } finally {
    unsubscribe();
  }
}

/**
 * Sürdürülecek konuşma eşiği geçmişse (Ayarlar: otomatik özetleme eşiği) ajan
 * çalışmadan ÖNCE özetlenir — duvara çarpıp hata almadan. Özetlenemezse ve
 * konuşma neredeyse doluysa (FORCE_NEW_PERCENT) yeni konuşmayla başlanır.
 */
async function compactIfNeeded(
  agent: AgentDefinition,
  cwd: string,
  cfg: ProviderConfig,
  bus: EventBus,
  abortController: AbortController,
  resume: string,
  opts: RunAgentOptions,
): Promise<{ resume: string | undefined; opts: RunAgentOptions }> {
  const live = withLiveResilience(cfg);
  const info = contextInfo(agent.config.model ?? cfg.model, live);
  const tokens = opts.contextTokens!;
  // Panel, sürdürülen konuşmanın doluluğunu ajan daha yanıt vermeden görsün
  bus.emit({ type: "context_usage", agent: agent.key, tokens, window: info?.window, limit: info?.limit });
  const esik = compactPercent(live);
  if (!info || esik <= 0) return { resume, opts };
  const pct = (tokens / info.limit) * 100;
  if (pct < esik) return { resume, opts };

  const r = await compactWithRetry(agent, resume, cwd, cfg, bus, abortController, "esik", tokens);
  if (r.ok) {
    bus.emit({ type: "context_compacted", agent: agent.key, ok: true, pre: r.pre, post: r.post });
    if (r.post)
      bus.emit({ type: "context_usage", agent: agent.key, tokens: r.post, window: info.window, limit: info.limit });
    return { resume, opts: { ...opts, contextTokens: r.post } };
  }
  const yeni = pct >= FORCE_NEW_PERCENT;
  bus.emit({
    type: "context_compacted",
    agent: agent.key,
    ok: false,
    error: r.error,
    fallback: yeni ? "yeni" : "devam",
  });
  return yeni ? { resume: undefined, opts: { ...opts, contextTokens: undefined } } : { resume, opts };
}

async function runAgentInner(
  agent: AgentDefinition,
  prompt: string,
  cwd: string,
  cfg: ProviderConfig,
  bus: EventBus,
  abortController: AbortController,
  resume: string | undefined,
  opts: RunAgentOptions,
  retries: () => number,
  outputLimit: () => { hits: number; limit: number } | undefined,
): Promise<AgentRunResult> {
  const session: SessionHolder = { id: resume, contextTokens: opts.contextTokens };
  // Sürdürülen konuşmada önceki görevlerin kesilmiş yanıtları sayılmasın
  const limitsBefore = resume ? await countOutputLimits(resume, cwd) : 0;
  let result = await executeWithRetry(agent, prompt, cwd, cfg, bus, true, abortController, session, opts);
  // Şemasız yedeğe düşüldüyse structured zaten beklenmez — onarım turu denenmez
  let schemaless = false;
  // Onarım turunun sonucu (structured yine gelmezse kartta sebep olarak yazılır)
  let repairOutcome: "repair_text" | "repair_failed" | undefined;

  if (result === SCHEMA_FAILED) {
    schemaless = true;
    const note = `${agent.name}: şemaya uygun çıktı üretilemedi (error_max_structured_output_retries) — şemasız yeniden deneniyor`;
    console.warn(`\n⚠ ${note}`);
    bus.emit({ type: "agent_text", agent: agent.key, text: `⚠ ${note}` });
    // Şemasız deneme TAZE oturumla yapılır: şema turlarıyla dolmuş oturumu
    // sürdürmek yerine aynı prompt baştan koşar (mevcut davranış korunuyor)
    const fresh: SessionHolder = { id: resume };
    result = await executeWithRetry(agent, prompt, cwd, cfg, bus, false, abortController, fresh, opts);
    if (result === SCHEMA_FAILED) {
      throw new Error(`${agent.name} hata ile durdu: error_max_structured_output_retries (şemasız denemede de)`);
    }
  }

  // Sessiz bozulma: koşu başarılı ama structured yok (bkz. REPAIR_PROMPT). Aynı
  // oturum bir kez daha, şemayla ve kısa bir onarım prompt'uyla sürdürülür.
  if (agent.outputSchema && !schemaless && result.structured === undefined && result.sessionId) {
    const note = `${agent.name}: yapılandırılmış çıktı gelmedi — aynı oturumda şemayla onarım turu isteniyor`;
    console.warn(`\n⚠ ${note}`);
    bus.emit({ type: "agent_text", agent: agent.key, text: `⚠ ${note}` });
    const repairSession: SessionHolder = { id: result.sessionId };
    const repaired = await executeWithRetry(
      agent,
      REPAIR_PROMPT,
      cwd,
      cfg,
      bus,
      true,
      abortController,
      repairSession,
      opts,
    );
    if (repaired !== SCHEMA_FAILED) {
      const metrics = mergeMetrics(result.metrics, repaired.metrics);
      if (repaired.structured !== undefined) {
        result = { ...repaired, metrics };
      } else {
        result = { ...result, metrics }; // onarım da metinle döndü — ilk metin daha bilgili
        repairOutcome = "repair_text";
      }
    } else {
      repairOutcome = "repair_failed";
    }
  }

  // Yanıt sınırına takılma: Claude Code sessizce sürdürdüğü için kayıttan sayılır.
  // Sürdürme tükendiyse (hata mesajı) zaten anında bildirildi — iki kez sayılmasın
  if (!outputLimit() && result.sessionId) {
    const after = await countOutputLimits(result.sessionId, cwd);
    const hits = (after ?? 0) - (result.sessionId === resume ? (limitsBefore ?? 0) : 0);
    if (hits > 0) {
      const limit = cfg.limits?.maxOutputTokens ?? DEFAULT_OUTPUT_RESERVE;
      console.warn(
        `  ✂ ${agent.name}: ${hits} yanıt sınıra (${limit} jeton) takılıp kesildi — Claude Code devam ettirdi`,
      );
      bus.emit({ type: "output_limit", agent: agent.key, limit, hits });
    }
  }

  if (agent.outputSchema && result.structured === undefined) {
    result = {
      ...result,
      miss: {
        reason: schemaless ? "schemaless" : (repairOutcome ?? "no_session"),
        retries: retries(),
        ...(outputLimit() ? { outputLimit: outputLimit() } : {}),
      },
    };
  }

  if (agent.outputSchema && result.structured === undefined) {
    console.warn(`⚠ ${agent.name}: yapılandırılmış çıktı alınamadı, metin kullanılacak`);
  }

  // Yapılandırılmış çıktı yoksa çıktı = ajanın bu koşuda yazdığı her şey. Yalnızca son mesaj
  // alınırsa önceki mesajda yazılan plan onay kartında görünmez ve sonraki ajana da gitmez.
  const { fullText, ...sonuc } = result as QueryResult;
  result = sonuc.structured === undefined && fullText ? { ...sonuc, text: fullText } : sonuc;

  if (result.metrics) {
    const m = result.metrics;
    const sn = (ms: number) => (ms / 1000).toFixed(1);
    console.log(
      `  📊 ${sn(m.durationMs)}sn (API ${sn(m.apiDurationMs)}sn) · ${m.turns} tur · ` +
        `${m.inputTokens} girdi / ${m.outputTokens} çıktı jeton`,
    );
    // Birden fazla model = arka planda ikinci bir model çalışmış (ör. SMALL_FAST)
    if (m.perModel.length > 1) {
      console.log(`  📊 ${m.perModel.map((p) => `${p.model}: ${p.inputTokens}/${p.outputTokens}`).join(" · ")}`);
    }
  }

  bus.emit({
    type: "agent_finished",
    agent: agent.key,
    output: result.text,
    structured: result.structured,
    metrics: result.metrics,
    sessionId: result.sessionId,
  });
  return result;
}

const EFFORT_TR: Record<string, string> = {
  off: "kapalı",
  low: "düşük",
  medium: "orta",
  high: "yüksek",
  xhigh: "çok yüksek",
  max: "en yüksek",
};

/** Modelin kabul etmediği akıl yürütme düzeyi için kullanıcıya gidecek açık hata metni */
function effortFailure(effort: string | undefined, info: ClassifiedError, raw: string): string {
  const sent = effort ? `“${EFFORT_TR[effort] ?? effort}”` : "varsayılan (yüksek)";
  const ok = info.expected?.length
    ? ` Sunucunun kabul ettiği: ${info.expected.map((v) => (EFFORT_TR[v] ? `${EFFORT_TR[v]} (${v})` : v)).join(", ")}.`
    : "";
  return (
    `Model bu akıl yürütme düzeyini kabul etmiyor (gönderilen: ${sent}).${ok} ` +
    `Sağ sütundaki "Akıl yürütme"yi değiştirip görevi yeniden başlat; yeniden denemek düzeltmez. ` +
    `Sunucunun hata metni: ${raw}`
  );
}
