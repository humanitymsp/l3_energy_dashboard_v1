// In-app documentation.
//
// Served from /wiki/*.md (copied from docs/wiki at build time) rather than
// embedded in the bundle, so the text can be corrected on a live site without
// a rebuild - which matters when the correction is an operational one found
// at 2am.
//
// Full-text search across all pages, because the realistic use is "something
// is wrong and I need the answer now", not reading cover to cover.
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { BookOpen, Loader2, Search } from 'lucide-react';

interface Page {
  slug: string;
  title: string;
  group: string;
  file: string;
}

const PAGES: Page[] = [
  { slug: 'overview', title: 'What this system is', group: 'Start here', file: '01-overview.md' },
  { slug: 'residents', title: 'Resident guide', group: 'Start here', file: '02-resident-guide.md' },
  { slug: 'keys', title: 'Keys and secrets', group: 'Start here', file: '11-keys-and-secrets.md' },
  { slug: 'daily', title: 'Daily operations', group: 'Using the system', file: '03-daily-operations.md' },
  { slug: 'laundry', title: 'Laundry in depth', group: 'Using the system', file: '04-laundry-operations.md' },
  { slug: 'users', title: 'Users and access', group: 'Administration', file: '05-admin-users.md' },
  { slug: 'platform', title: 'Platform console', group: 'Administration', file: '06-admin-platform.md' },
  { slug: 'backup', title: 'Backup and recovery', group: 'Administration', file: '07-backup-recovery.md' },
  { slug: 'troubleshooting', title: 'Troubleshooting', group: 'Operations', file: '08-troubleshooting.md' },
  { slug: 'commissioning', title: 'Commissioning a property', group: 'Operations', file: '09-new-site.md' },
  { slug: 'bench', title: 'Bench setup (no router)', group: 'Operations', file: '12-bench-setup.md' },
  { slug: 'reference', title: 'Reference', group: 'Operations', file: '10-reference.md' },
];

export default function Wiki() {
  const [params, setParams] = useSearchParams();
  const active = PAGES.find((p) => p.slug === params.get('p')) || PAGES[0];

  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [corpus, setCorpus] = useState<Record<string, string>>({});

  useEffect(() => {
    setLoading(true);
    fetch(`/wiki/${active.file}`)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${r.status}`))))
      .then(setContent)
      .catch(() => setContent('# Not available\n\nThis page could not be loaded.'))
      .finally(() => setLoading(false));
  }, [active]);

  // Load every page once, lazily, so search covers the whole manual.
  useEffect(() => {
    if (!query.trim() || Object.keys(corpus).length > 0) return;
    Promise.all(
      PAGES.map((page) =>
        fetch(`/wiki/${page.file}`)
          .then((r) => (r.ok ? r.text() : ''))
          .then((text) => [page.slug, text] as const)
          .catch(() => [page.slug, ''] as const)
      )
    ).then((entries) => setCorpus(Object.fromEntries(entries)));
  }, [query, corpus]);

  const results = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle || Object.keys(corpus).length === 0) return [];

    return PAGES.map((page) => {
      const text = corpus[page.slug] || '';
      const lower = text.toLowerCase();
      const index = lower.indexOf(needle);
      if (index === -1) return null;

      const start = Math.max(0, index - 60);
      return {
        page,
        hits: lower.split(needle).length - 1,
        excerpt: `${start > 0 ? '…' : ''}${text.slice(start, index + needle.length + 90).replace(/\n+/g, ' ')}…`,
      };
    })
      .filter(Boolean)
      .sort((a, b) => b!.hits - a!.hits) as Array<{ page: Page; hits: number; excerpt: string }>;
  }, [query, corpus]);

  const groups = [...new Set(PAGES.map((p) => p.group))];

  return (
    <div className="flex flex-col lg:flex-row gap-6">
      <aside className="lg:w-60 flex-shrink-0">
        <div className="flex items-center gap-2 mb-3">
          <BookOpen className="h-4 w-4 text-primary" />
          <h1 className="text-sm font-semibold text-foreground">Documentation</h1>
        </div>

        <div className="relative mb-3">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search all pages…"
            className="w-full pl-7 pr-2 py-1.5 border border-border rounded bg-background text-foreground text-xs"
          />
        </div>

        {query.trim() ? (
          <div className="space-y-1">
            {results.length === 0 ? (
              <p className="text-xs text-muted-foreground px-1">No matches.</p>
            ) : (
              results.map(({ page, hits, excerpt }) => (
                <button
                  key={page.slug}
                  onClick={() => {
                    setParams({ p: page.slug });
                    setQuery('');
                  }}
                  className="w-full text-left px-2 py-1.5 rounded hover:bg-accent"
                >
                  <div className="text-xs text-foreground flex items-center justify-between gap-2">
                    {page.title}
                    <span className="text-[10px] text-muted-foreground">{hits}</span>
                  </div>
                  <div className="text-[10px] text-muted-foreground line-clamp-2">{excerpt}</div>
                </button>
              ))
            )}
          </div>
        ) : (
          <nav>
            {groups.map((group) => (
              <div key={group} className="mb-3">
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground px-2 mb-1">
                  {group}
                </div>
                {PAGES.filter((p) => p.group === group).map((page) => (
                  <button
                    key={page.slug}
                    onClick={() => setParams({ p: page.slug })}
                    className={`w-full text-left px-2 py-1.5 rounded text-xs transition-colors ${
                      active.slug === page.slug
                        ? 'bg-primary/10 text-primary font-medium'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                    }`}
                  >
                    {page.title}
                  </button>
                ))}
              </div>
            ))}
          </nav>
        )}
      </aside>

      <article className="flex-1 min-w-0 border border-border rounded-md bg-card p-6 overflow-x-auto">
        {loading ? (
          <div className="flex items-center justify-center py-16 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin mr-2" />
            Loading
          </div>
        ) : (
          <div className="prose-wiki">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                h1: ({ children }) => (
                  <h1 className="text-xl font-semibold text-foreground mb-3">{children}</h1>
                ),
                h2: ({ children }) => (
                  <h2 className="text-base font-semibold text-foreground mt-6 mb-2 pb-1 border-b border-border">
                    {children}
                  </h2>
                ),
                h3: ({ children }) => (
                  <h3 className="text-sm font-semibold text-foreground mt-4 mb-1.5">{children}</h3>
                ),
                p: ({ children }) => (
                  <p className="text-sm text-foreground leading-relaxed mb-3">{children}</p>
                ),
                ul: ({ children }) => (
                  <ul className="list-disc pl-5 mb-3 space-y-1 text-sm text-foreground">{children}</ul>
                ),
                ol: ({ children }) => (
                  <ol className="list-decimal pl-5 mb-3 space-y-1 text-sm text-foreground">{children}</ol>
                ),
                li: ({ children }) => <li className="leading-relaxed">{children}</li>,
                code: ({ children, className }) =>
                  className ? (
                    <code className="font-mono text-xs">{children}</code>
                  ) : (
                    <code className="font-mono text-[12px] px-1 py-0.5 rounded bg-muted text-foreground">
                      {children}
                    </code>
                  ),
                pre: ({ children }) => (
                  <pre className="bg-background border border-border rounded p-3 mb-3 overflow-x-auto text-xs">
                    {children}
                  </pre>
                ),
                table: ({ children }) => (
                  <div className="overflow-x-auto mb-4">
                    <table className="w-full text-sm border border-border rounded">{children}</table>
                  </div>
                ),
                thead: ({ children }) => <thead className="bg-muted/50">{children}</thead>,
                th: ({ children }) => (
                  <th className="text-left text-[11px] uppercase tracking-wider text-muted-foreground font-medium px-3 py-1.5 border-b border-border">
                    {children}
                  </th>
                ),
                td: ({ children }) => (
                  <td className="px-3 py-1.5 text-sm text-foreground border-b border-border/50 align-top">
                    {children}
                  </td>
                ),
                blockquote: ({ children }) => (
                  <blockquote className="border-l-2 border-amber-500 bg-amber-500/5 pl-3 py-2 mb-3 text-sm text-foreground">
                    {children}
                  </blockquote>
                ),
                a: ({ children, href }) => (
                  <a href={href} className="text-primary hover:underline">
                    {children}
                  </a>
                ),
                strong: ({ children }) => (
                  <strong className="font-semibold text-foreground">{children}</strong>
                ),
                hr: () => <hr className="border-border my-5" />,
              }}
            >
              {content}
            </ReactMarkdown>
          </div>
        )}
      </article>
    </div>
  );
}
