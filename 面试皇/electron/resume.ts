import type { Resume } from '../shared/contracts';

type Section = keyof Resume['profile'];

const sectionHeadings: { section: Section; pattern: RegExp }[] = [
  { section: 'skills', pattern: /^(?:专业技能|技能特长|技术栈|技能|skills?)\s*[:：]?\s*(.*)$/i },
  { section: 'projects', pattern: /^(?:项目经历|项目经验|项目实践|个人项目|projects?)\s*[:：]?\s*(.*)$/i },
  { section: 'experience', pattern: /^(?:工作经历|工作经验|实习经历|实习经验|employment|experience)\s*[:：]?\s*(.*)$/i },
];

const otherHeading = /^(?:教育背景|教育经历|个人简介|自我评价|证书|荣誉奖项|联系方式|education|summary|contact)\s*[:：]?$/i;
const knownSkills = [
  'Python', 'Java', 'JavaScript', 'TypeScript', 'React', 'Vue', 'Go', 'C++', 'SQL',
  'MySQL', 'PostgreSQL', 'Redis', 'Docker', 'Kubernetes', 'PyTorch', 'Spring Boot',
  'Node.js', 'Linux', '机器学习', '深度学习', '大模型', '计算机视觉',
];

function unique(items: string[], limit: number): string[] {
  return [...new Set(items.map((item) => item.trim()).filter(Boolean))].slice(0, limit);
}

export function extractResumeProfile(text: string): Resume['profile'] {
  const profile: Resume['profile'] = { skills: [], projects: [], experience: [] };
  let section: Section | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^[•·●▪\-]+\s*/, '');
    if (!line) continue;
    const heading = sectionHeadings.find((candidate) => candidate.pattern.test(line));
    if (heading) {
      section = heading.section;
      const trailing = line.match(heading.pattern)?.[1]?.trim();
      if (trailing) profile[section].push(trailing.slice(0, 240));
      continue;
    }
    if (otherHeading.test(line)) {
      section = null;
      continue;
    }
    if (section && line.length <= 240) profile[section].push(line);
  }
  if (!profile.skills.length) {
    profile.skills = knownSkills.filter((skill) => {
      const escaped = skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^A-Za-z])${escaped}(?=$|[^A-Za-z])`, 'i').test(text);
    });
  }
  if (!profile.projects.length) {
    profile.projects = text.split(/\r?\n/).map((line) => line.trim())
      .filter((line) => /项目|系统|平台/.test(line) && line.length >= 6 && line.length <= 180).slice(0, 8);
  }
  if (!profile.experience.length) {
    profile.experience = text.split(/\r?\n/).map((line) => line.trim())
      .filter((line) => /实习|任职|工作经历|有限公司/.test(line) && line.length >= 6 && line.length <= 180).slice(0, 8);
  }
  return {
    skills: unique(profile.skills, 24),
    projects: unique(profile.projects, 12),
    experience: unique(profile.experience, 12),
  };
}
