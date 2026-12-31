import { createGithubIssuesSource } from './github-issues.mjs';
import { createMarkdownPlanSource } from './markdown-plan.mjs';

export function getTaskSource(kind = 'markdown-plan', options = {}) {
  if (kind === 'github-issues') return createGithubIssuesSource(options);
  return createMarkdownPlanSource(options);
}
