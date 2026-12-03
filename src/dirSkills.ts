import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";

/**
 * Mıntıka becerileri: hedef dizinin ALT klasörlerindeki `.claude/skills/<ad>/SKILL.md`
 * dosyaları (ör. bir klasörün altındaki depoların kendi becerileri).
 *
 * Neden gerekli (sahte model sunucusuyla ölçüldü): Claude Code hedef dizinin KÖKÜNDEKİ
 * `.claude/skills`'i kendisi bulup ajana gösteriyor, ama alt klasördekileri — ajan o
 * klasörden dosya okusa bile — göstermiyor. Kökteki beceriler bu yüzden burada taranmaz
 * (iki kez listelenmesin).
 *
 * Beceri istemin içine gömülmez: ad + açıklama + dosya yolu yazılır, ajan Read ile okur
 * (Kurmay'ın kendi becerileriyle aynı yöntem).
 */
export interface DirSkill {
  name: string;
  description: string;
  /** SKILL.md'nin tam yolu */
  absPath: string;
  /** Becerinin ait olduğu klasör, hedef dizine göre ("/" ile; ör. "siparis-servisi") */
  dir: string;
}

/** İçine girilmeyen klasörler (bağımlılık / derleme çıktısı) — gizli klasörler de atlanır */
const SKIP = new Set(["node_modules", "target", "build", "dist", "vendor", "bin", "obj", "out", "packages"]);
/** Hedef dizinin kaç kat altına bakılır (1 = doğrudan alt klasörler) */
const MAX_DEPTH = 2;
const MAX_DIRS = 3000;
const MAX_SKILLS = 60;
const MAX_DESCRIPTION = 300;
/** Her ajan koşusunda diske bakılmasın: dizin başına kısa süreli önbellek */
const CACHE_MS = 30_000;
const cache = new Map<string, { at: number; skills: DirSkill[] }>();

function readSkills(folder: string, root: string): DirSkill[] {
  const skillsDir = path.join(folder, ".claude", "skills");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return []; // bu klasörün becerisi yok
  }
  const out: DirSkill[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const file = path.join(skillsDir, e.name, "SKILL.md");
    try {
      const { data } = matter(fs.readFileSync(file, "utf8"));
      const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : e.name;
      const text = typeof data.description === "string" ? data.description.replace(/\s+/g, " ").trim() : "";
      out.push({
        name,
        description: text.length > MAX_DESCRIPTION ? text.slice(0, MAX_DESCRIPTION - 1) + "…" : text,
        absPath: file,
        dir: path.relative(root, folder).split(path.sep).join("/"),
      });
    } catch {
      /* SKILL.md yok ya da başlığı okunamıyor — bu beceri atlanır */
    }
  }
  return out;
}

/** Hedef dizinin alt klasörlerindeki becerileri bulur (klasör adına, sonra beceri adına göre sıralı) */
export function findDirSkills(targetDir: string): DirSkill[] {
  const root = path.resolve(targetDir);
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.skills;

  const skills: DirSkill[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name.toLowerCase())) continue;
      if (++seen > MAX_DIRS) return;
      const sub = path.join(dir, e.name);
      skills.push(...readSkills(sub, root));
      if (depth < MAX_DEPTH) walk(sub, depth + 1);
    }
  };
  walk(root, 1);

  skills.sort((a, b) => a.dir.localeCompare(b.dir, "tr") || a.name.localeCompare(b.name, "tr"));
  const result = skills.slice(0, MAX_SKILLS);
  cache.set(root, { at: Date.now(), skills: result });
  return result;
}

/**
 * Bir ajanın göreceği mıntıka becerileri: kapatılanlar (Aç/Kapat) çıkar; yazma kapsamı
 * bir mıntıkayla sınırlı ajan (dağıtım kopyası) yalnızca kendi mıntıkasındakileri görür.
 */
export function dirSkillsFor(targetDir: string, opts: { scope?: string; off?: readonly string[] } = {}): DirSkill[] {
  const scope = opts.scope ? path.resolve(opts.scope) : undefined;
  return findDirSkills(targetDir).filter((s) => {
    if (opts.off?.includes(s.name)) return false;
    if (!scope) return true;
    const rel = path.relative(scope, s.absPath);
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  });
}

/** Mıntıka becerilerini system prompt'un sonuna ekler (beceri yoksa prompt aynen döner) */
export function withDirSkills(systemPrompt: string, skills: DirSkill[]): string {
  if (skills.length === 0) return systemPrompt;
  return (
    systemPrompt +
    "\n\n## Mıntıka becerileri\n\n" +
    "Aşağıdaki beceri dosyaları adı yazan mıntıkanın (hedef dizindeki klasörün) kendi yöntemleridir. " +
    "O mıntıkadaki dosyalarla çalışacaksan ve beceri görevinle ilgiliyse, başlamadan ÖNCE dosyayı " +
    "Read aracıyla oku ve içindeki yöntemi uygula. Başka mıntıkanın becerisini kendi mıntıkana uygulama:\n\n" +
    skills
      .map(
        (s) =>
          `- **${s.name}** (mıntıka: ${s.dir})${s.description ? ` — ${s.description}` : ""}\n  Dosya: ${s.absPath}`,
      )
      .join("\n")
  );
}
