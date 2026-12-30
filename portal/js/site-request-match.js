export const platforms = {
  copilot: {
    name: 'Copilot',
    role: 'Changes the website itself, such as text, colors, layout or new features. Its work comes back as a pull request to review. Nothing goes live until someone merges it.',
    words: ['change', 'add', 'remove', 'fix', 'update', 'button', 'color', 'page', 'text', 'font', 'layout', 'headline', 'image', 'photo', 'link', 'menu', 'form', 'spelling', 'typo', 'footer', 'header', 'logo']
  },
  github: {
    name: 'GitHub',
    role: 'Where the website code is kept. Use it to review, approve, merge or undo changes. Merging makes a change go live.',
    words: ['merge', 'pull request', 'approve', 'review', 'branch', 'commit', 'revert', 'undo', 'issue']
  },
  cloudflare: {
    name: 'Cloudflare',
    role: 'Runs the live website. Use it to check deployments, the database, secrets and the domain. It does not edit pages.',
    words: ['deploy', 'deployment', 'rollback', 'roll back', 'database', 'secret', 'domain', 'dns', 'worker', 'server', 'hosting', 'ssl', 'cache', 'offline', 'outage', 'site is down', 'not loading']
  },
  perplexity: {
    name: 'Perplexity',
    role: 'Research and writing help, such as ideas, wording or answers to questions. It does not change the website.',
    words: ['research', 'idea', 'ideas', 'blog', 'write', 'draft', 'wording', 'competitor', 'competitors', 'price', 'prices', 'how do', 'what is', 'find out', 'suggest', 'recommend']
  }
};

function score(text, key) {
  return platforms[key].words.filter(word => new RegExp(`\\b${word}(s|d|ed|ing)?\\b`, 'i').test(text)).length;
}

// Returns a clearly better platform for the text, or null to leave the choice alone.
export function betterPlatform(text, chosen) {
  const [best] = Object.keys(platforms).map(key => ({ key, points: score(text, key) })).sort((a, b) => b.points - a.points);
  return best.points > score(text, chosen) ? best.key : null;
}
