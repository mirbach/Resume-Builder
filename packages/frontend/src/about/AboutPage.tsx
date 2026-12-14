import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import '@fontsource/space-grotesk/700.css';
import './about.css';
import { getPublicResume } from '../lib/api';
import { resolveResume } from '../lib/resolve';
import type { Language, ResolvedResume } from '../lib/types';

/**
 * Public "About me" web page, rendered from the same data as the resume documents.
 *
 *   /about            standalone page with a top bar and footer
 *   /about?embed=1    chrome-free variant for an <iframe>; it reports its height to the
 *                     parent with postMessage({ type: 'sovereign-about:height', height })
 *   ?lang=de          German copy (default: English)
 *
 * Deliberately left out of a public page: the phone number, the references (they name
 * other people) and the project list. A client is named only by uploading its logo to a
 * project (editor → Projects → Client logo); those logos run in the banner below the stats.
 */

const SITE_URL = 'https://sovereigncyber.us';

/** The "Get in touch" buttons open a mail to this address. */
const CONTACT_EMAIL = 'contact@sovereigncyber.us';

/** Shown as "50+ projects delivered". The resume lists fewer, so this is not derived from it. */
const PROJECTS_DELIVERED = 50;
export const EMBED_HEIGHT_MESSAGE = 'sovereign-about:height';

const COPY: Record<Language, Record<string, string>> = {
  en: {
    eyebrow: 'About me',
    contact: 'Get in touch',
    story: 'The story so far',
    expertise: 'Expertise',
    career: 'Career',
    products: 'Products I built',
    credentials: 'Credentials',
    clients: 'Clients I have worked with',
    certifications: 'Certifications',
    education: 'Education',
    languages: 'Languages',
    years: 'years in IT and security',
    certs: 'certifications',
    projectCount: 'projects delivered',
    companies: 'organizations',
    showMore: 'Show more',
    highlights: 'Highlights',
    hide: 'Hide',
    visit: 'Visit',
    ctaTitle: 'Let’s work on something together',
    ctaText: 'Security architecture, identity, detection and response — get in touch.',
    loading: 'Loading…',
    unavailable: 'This page is not available right now.',
    home: 'Back to Sovereign Cyber',
  },
  de: {
    eyebrow: 'Über mich',
    contact: 'Kontakt aufnehmen',
    story: 'Mein Werdegang',
    expertise: 'Expertise',
    career: 'Karriere',
    products: 'Produkte, die ich gebaut habe',
    credentials: 'Qualifikationen',
    clients: 'Kunden, für die ich gearbeitet habe',
    certifications: 'Zertifizierungen',
    education: 'Ausbildung',
    languages: 'Sprachen',
    years: 'Jahre in IT und Sicherheit',
    certs: 'Zertifizierungen',
    projectCount: 'umgesetzte Projekte',
    companies: 'Organisationen',
    showMore: 'Mehr anzeigen',
    highlights: 'Highlights',
    hide: 'Ausblenden',
    visit: 'Ansehen',
    ctaTitle: 'Lassen Sie uns zusammenarbeiten',
    ctaText: 'Sicherheitsarchitektur, Identität, Erkennung und Reaktion — melden Sie sich.',
    loading: 'Wird geladen…',
    unavailable: 'Diese Seite ist gerade nicht verfügbar.',
    home: 'Zurück zu Sovereign Cyber',
  },
};

// ---------- helpers ----------

/** Earliest four-digit year found in the experience periods → whole years until now. */
function yearsOfExperience(resume: ResolvedResume): number {
  const years = resume.experience
    .flatMap((e) => e.period.match(/\b(19|20)\d{2}\b/g) ?? [])
    .map(Number);
  if (years.length === 0) return 0;
  return Math.max(0, new Date().getFullYear() - Math.min(...years));
}

/** First paragraph (or the first two sentences) is the lead; the rest is the story. */
function splitSummary(summary: string): { lead: string; rest: string[] } {
  const paragraphs = summary.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const first = paragraphs[0] ?? '';
  const others = paragraphs.slice(1);
  if (first.length <= 340) return { lead: first, rest: others };
  // A long opening paragraph: the lead is its first sentences (up to ~340 characters),
  // the remainder continues the story.
  const sentences = first.split(/(?<=[.!?])\s+/);
  let lead = sentences[0];
  let i = 1;
  while (i < sentences.length && (lead + ' ' + sentences[i]).length <= 340) lead += ' ' + sentences[i++];
  const remainder = sentences.slice(i);
  const rest: string[] = [];
  for (let j = 0; j < remainder.length; j += 3) rest.push(remainder.slice(j, j + 3).join(' '));
  return { lead, rest: [...rest, ...others] };
}

function safeUrl(url?: string): string | undefined {
  if (!url) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
  return /^https?:\/\//i.test(withScheme) ? withScheme : undefined;
}

interface Client {
  name: string;
  logo: string;
  url?: string;
}

/** One entry per client company (case-insensitive), taken from projects that have a client logo. */
/** Near-square marks (a symbol with little text) read too small at the wordmark height. */
function markTall(e: React.SyntheticEvent<HTMLImageElement>) {
  const img = e.currentTarget;
  if (img.naturalHeight > img.naturalWidth * 1.1) img.classList.add('is-tall');
}

function clientsWithLogo(resume: ResolvedResume): Client[] {
  const byName = new Map<string, Client>();
  for (const p of resume.projects) {
    const name = p.company?.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const entry = byName.get(key);
    const url = safeUrl(p.clientWebsite);
    if (entry) {
      // The logo and the website may sit on different projects of the same client.
      if (!entry.logo && p.clientLogo) entry.logo = p.clientLogo;
      if (!entry.url && url) entry.url = url;
    } else {
      byName.set(key, { name, logo: p.clientLogo ?? '', url });
    }
  }
  // A client is named only if it has a logo.
  return [...byName.values()].filter((c) => c.logo);
}

/**
 * Logos running right to left. The track holds two identical halves and slides by exactly
 * one half, so the loop has no visible seam; each half is repeated until it is wider than
 * a large screen. The second half is hidden from assistive technology.
 */
function ClientBanner({ clients, label }: { clients: Client[]; label: string }) {
  const repeat = Math.max(1, Math.ceil(12 / clients.length));
  const half = Array.from({ length: repeat }, () => clients).flat();
  // About 50 px per second, whatever the number of logos.
  const seconds = Math.max(20, Math.round((half.length * 190) / 50));
  const renderHalf = (hidden: boolean) => (
    <ul className="ab-marquee-half" aria-hidden={hidden || undefined}>
      {half.map((c, i) => (
        <li className="ab-logo" key={`${c.name}-${i}`}>
          {c.url ? (
            <a
              className="ab-logo-body"
              href={c.url}
              target="_blank"
              rel="noopener noreferrer"
              // The repeated half is hidden from assistive technology, so keep it out of the tab order too.
              tabIndex={hidden ? -1 : undefined}
            >
              <img
                src={c.logo}
                alt={hidden ? '' : c.name}
                loading="eager"
                draggable={false}
                onLoad={markTall}
              />
            </a>
          ) : (
            <span className="ab-logo-body">
              <img
                src={c.logo}
                alt={hidden ? '' : c.name}
                loading="eager"
                draggable={false}
                onLoad={markTall}
              />
            </span>
          )}
        </li>
      ))}
    </ul>
  );
  return (
    <section className="ab-clients" aria-label={label}>
      <div className="ab-wrap">
        <div className="ab-eyebrow">{label}</div>
      </div>
      <div className="ab-marquee" style={{ ['--ab-marquee-seconds' as string]: `${seconds}s` }}>
        <div className="ab-marquee-track">
          {renderHalf(false)}
          <div className="ab-marquee-dup">{renderHalf(true)}</div>
        </div>
      </div>
    </section>
  );
}

function Reveal({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(!enabled);
  useEffect(() => {
    if (!enabled || shown || !ref.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setShown(true);
          observer.disconnect();
        }
      },
      { rootMargin: '0px 0px -8% 0px' },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [enabled, shown]);
  return (
    <div ref={ref} className={enabled ? `reveal${shown ? ' in' : ''}` : undefined}>
      {children}
    </div>
  );
}

const LinkedInIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M4.98 3.5C4.98 4.88 3.88 6 2.5 6S0 4.88 0 3.5 1.12 1 2.5 1 4.98 2.12 4.98 3.5zM.5 8h4V24h-4V8zM8 8h3.83v2.38h.05c.53-1.01 1.82-2.08 3.75-2.08 4.01 0 4.75 2.63 4.75 6.05V24h-4v-8.44c0-2.02-.04-4.62-2.82-4.62-2.83 0-3.27 2.21-3.27 4.48V24H8V8z" />
  </svg>
);
const GitHubIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.15.08 1.76 1.19 1.76 1.19 1.03 1.76 2.69 1.25 3.35.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.58.23 2.75.11 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.38-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z" />
  </svg>
);
const GlobeIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm6.93 9h-3.05a15.6 15.6 0 0 0-1.4-6.02A8.03 8.03 0 0 1 18.93 11zM12 4.04c.83 1.2 1.9 3.4 2.2 6.96H9.8c.3-3.56 1.37-5.76 2.2-6.96zM4.26 13h3.05c.14 2.2.7 4.3 1.4 6.02A8.03 8.03 0 0 1 4.26 13zm3.05-2H4.26a8.03 8.03 0 0 1 4.45-6.02A15.6 15.6 0 0 0 7.31 11zM12 19.96c-.83-1.2-1.9-3.4-2.2-6.96h4.4c-.3 3.56-1.37 5.76-2.2 6.96zM15.29 19.02c.7-1.72 1.26-3.82 1.4-6.02h3.05a8.03 8.03 0 0 1-4.45 6.02z" />
  </svg>
);

// ---------- page ----------

export default function AboutPage() {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const embed = params.get('embed') === '1' || params.get('embed') === 'true';
  const [lang, setLang] = useState<Language>(params.get('lang') === 'de' ? 'de' : 'en');
  const t = COPY[lang];

  const [data, setData] = useState<{ resume: ResolvedResume | null; raw: Awaited<ReturnType<typeof getPublicResume>> | null; error: boolean }>({
    resume: null,
    raw: null,
    error: false,
  });
  const [openSkills, setOpenSkills] = useState<Record<string, boolean>>({});
  const [openJobs, setOpenJobs] = useState<Record<string, boolean>>({});
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    getPublicResume()
      .then((raw) => {
        if (!cancelled) setData({ raw, resume: null, error: false });
      })
      .catch(() => {
        if (!cancelled) setData({ raw: null, resume: null, error: true });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const resume = useMemo(
    () => (data.raw ? resolveResume(data.raw.resume, lang) : null),
    [data.raw, lang],
  );

  useEffect(() => {
    if (resume) document.title = `${resume.personal.name} — ${t.eyebrow} | Sovereign Cyber`;
  }, [resume, t.eyebrow]);

  // Embedded: tell the parent page how tall the content is so it can size the iframe.
  useEffect(() => {
    if (!embed || window.parent === window || !rootRef.current) return;
    const el = rootRef.current;
    const send = () =>
      window.parent.postMessage({ type: EMBED_HEIGHT_MESSAGE, height: Math.ceil(el.getBoundingClientRect().height) }, '*');
    const observer = new ResizeObserver(send);
    observer.observe(el);
    send();
    return () => observer.disconnect();
  }, [embed, resume]);

  const cls = `about${embed ? ' is-embed' : ''}`;

  if (data.error) {
    return (
      <div className={cls} ref={rootRef}>
        <div className="ab-state">
          <div>
            <p>{t.unavailable}</p>
            {!embed && (
              <p style={{ marginTop: 16 }}>
                <a className="ab-pill" href={SITE_URL}>{t.home}</a>
              </p>
            )}
          </div>
        </div>
      </div>
    );
  }
  if (!resume) {
    return (
      <div className={cls} ref={rootRef}>
        <div className="ab-state">{t.loading}</div>
      </div>
    );
  }

  const { personal } = resume;
  const { lead, rest } = splitSummary(resume.summary);
  const years = yearsOfExperience(resume);
  const links = [
    { href: safeUrl(personal.linkedin), label: 'LinkedIn', icon: <LinkedInIcon /> },
    { href: safeUrl(personal.github), label: 'GitHub', icon: <GitHubIcon /> },
    { href: safeUrl(personal.website), label: 'Website', icon: <GlobeIcon /> },
  ].filter((l) => l.href);
  const stats = [
    { count: years, shown: `${years}+`, label: t.years },
    { count: resume.experience.length, shown: String(resume.experience.length), label: t.companies },
    // The resume lists only a selection of projects, so this is a fixed figure, not a count.
    { count: PROJECTS_DELIVERED, shown: `${PROJECTS_DELIVERED}+`, label: t.projectCount },
    { count: resume.certifications.length, shown: String(resume.certifications.length), label: t.certs },
  ].filter((s) => s.count > 0);
  const reveal = !embed;
  const clients = clientsWithLogo(resume);
  const initials = personal.name
    .split(/\s+/)
    .map((w) => w[0])
    .slice(0, 2)
    .join('');

  return (
    <div className={cls} ref={rootRef}>
      {!embed && (
        <header className="ab-nav">
          <div className="ab-wrap">
            <a href={SITE_URL} aria-label="Sovereign Cyber">
              <img src="/sovereign-cyber-logo.png" alt="Sovereign Cyber" />
            </a>
            <div className="ab-lang" role="group" aria-label="Language">
              {(['en', 'de'] as Language[]).map((l) => (
                <button key={l} aria-pressed={lang === l} onClick={() => setLang(l)}>
                  {l.toUpperCase()}
                </button>
              ))}
            </div>
          </div>
        </header>
      )}

      <main>
        {/* Hero */}
        <section className="ab-hero">
          <div className="ab-wrap ab-hero-grid">
            <div>
              <div className="ab-eyebrow">{t.eyebrow}</div>
              <h1>{personal.name}</h1>
              {personal.title && <div className="ab-role">{personal.title}</div>}
              <p className="ab-lead">{lead}</p>
              <div className="ab-actions">
                <a className="ab-btn" href={`mailto:${CONTACT_EMAIL}`} target="_top">
                  {t.contact}
                </a>
                {links.map((l) => (
                  <a key={l.label} className="ab-pill" href={l.href} target="_blank" rel="noopener noreferrer">
                    {l.icon}
                    {l.label}
                  </a>
                ))}
              </div>
            </div>
            <div className="ab-portrait">
              {personal.photo ? (
                <div className="ab-portrait-frame">
                  <img src={personal.photo} alt={personal.name} />
                </div>
              ) : (
                <div className="ab-portrait-frame is-empty" aria-hidden="true">{initials}</div>
              )}
            </div>
          </div>
        </section>

        {stats.length > 0 && (
          <section className="ab-stats">
            <div className="ab-wrap">
              <ul>
                {stats.map((s) => (
                  <li key={s.label} className="ab-stat">
                    <b>{s.shown}</b>
                    <span>{s.label}</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>
        )}

        {clients.length > 0 && <ClientBanner clients={clients} label={t.clients} />}

        {rest.length > 0 && (
          <section className="ab-section">
            <div className="ab-wrap">
              <Reveal enabled={reveal}>
                <div className="ab-eyebrow">{t.story}</div>
                <div className="ab-story">
                  {rest.map((p, i) => (
                    <p key={i}>{p}</p>
                  ))}
                </div>
              </Reveal>
            </div>
          </section>
        )}

        {resume.skills.length > 0 && (
          <section className="ab-section" style={{ paddingTop: 0 }}>
            <div className="ab-wrap">
              <Reveal enabled={reveal}>
                <div className="ab-eyebrow">{t.expertise}</div>
                <div className="ab-cards" style={{ marginTop: 24 }}>
                  {resume.skills.map((s, i) => {
                    const open = openSkills[s.id];
                    const items = open ? s.items : s.items.slice(0, 8);
                    return (
                      <div className="ab-card" key={s.id}>
                        <div className="ab-num">{String(i + 1).padStart(2, '0')}</div>
                        <h3>{s.category}</h3>
                        <div className="ab-tags">
                          {items.map((item) => (
                            <span className="ab-tag" key={item}>{item}</span>
                          ))}
                          {s.items.length > 8 && (
                            <button
                              className="ab-more"
                              onClick={() => setOpenSkills((o) => ({ ...o, [s.id]: !open }))}
                            >
                              {open ? t.hide : `+${s.items.length - 8}`}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Reveal>
            </div>
          </section>
        )}

        {resume.experience.length > 0 && (
          <section className="ab-section" style={{ borderTop: '1px solid var(--c-border)' }}>
            <div className="ab-wrap">
              <div className="ab-eyebrow">{t.career}</div>
              <ul className="ab-timeline" style={{ marginTop: 24 }}>
                {resume.experience.map((job) => {
                  const wins = job.achievements.map((a) => a.result).filter(Boolean);
                  const open = openJobs[job.id];
                  return (
                    <li className="ab-job" key={job.id}>
                      <Reveal enabled={reveal}>
                        <div className="ab-period">{job.period}</div>
                        <h3>{job.role}</h3>
                        <div className="ab-company">
                          {job.company}
                          {job.location ? ` · ${job.location}` : ''}
                        </div>
                        {job.description && <p className="ab-desc">{job.description}</p>}
                        {wins.length > 0 && (
                          <>
                            <button
                              className="ab-more"
                              style={{ marginTop: 8, paddingLeft: 0 }}
                              aria-expanded={!!open}
                              onClick={() => setOpenJobs((o) => ({ ...o, [job.id]: !open }))}
                            >
                              {open ? t.hide : `${t.highlights} (${wins.length})`}
                            </button>
                            {open && (
                              <ul className="ab-wins">
                                {wins.map((w, i) => (
                                  <li key={i}>{w}</li>
                                ))}
                              </ul>
                            )}
                          </>
                        )}
                      </Reveal>
                    </li>
                  );
                })}
              </ul>
            </div>
          </section>
        )}

        {resume.products.length > 0 && (
          <section className="ab-section" style={{ borderTop: '1px solid var(--c-border)' }}>
            <div className="ab-wrap">
              <Reveal enabled={reveal}>
                <div className="ab-eyebrow">{t.products}</div>
                <div className="ab-cards" style={{ marginTop: 24 }}>
                  {resume.products.map((p) => {
                    const href = safeUrl(p.link);
                    return (
                      <div className="ab-card" key={p.id}>
                        <h3 style={{ marginBottom: 6 }}>{p.name}</h3>
                        <div className="ab-meta">{p.role}</div>
                        <p className="ab-desc">{p.description}</p>
                        {p.highlights.length > 0 && (
                          <ul className="ab-wins">
                            {p.highlights.slice(0, 3).map((h, i) => (
                              <li key={i}>{h}</li>
                            ))}
                          </ul>
                        )}
                        {href && (
                          <a className="ab-link" href={href} target="_blank" rel="noopener noreferrer">
                            {t.visit} →
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>
              </Reveal>
            </div>
          </section>
        )}

        {(resume.certifications.length > 0 || resume.education.length > 0 || resume.languages.length > 0) && (
          <section className="ab-section" style={{ borderTop: '1px solid var(--c-border)' }}>
            <div className="ab-wrap">
              <Reveal enabled={reveal}>
                <div className="ab-eyebrow">{t.credentials}</div>
                <div className="ab-cols" style={{ marginTop: 24 }}>
                  {resume.certifications.length > 0 && (
                    <div>
                      <h3>{t.certifications}</h3>
                      <ul>
                        {resume.certifications.map((c) => {
                          const href = safeUrl(c.url);
                          const inner = (
                            <>
                              <b>{c.name}</b>
                              <span>{[c.issuer, c.date].filter(Boolean).join(' · ')}</span>
                            </>
                          );
                          return (
                            <li key={c.id}>
                              {href ? (
                                <a href={href} target="_blank" rel="noopener noreferrer">{inner}</a>
                              ) : (
                                inner
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                  {resume.education.length > 0 && (
                    <div>
                      <h3>{t.education}</h3>
                      <ul>
                        {resume.education.map((e) => (
                          <li key={e.id}>
                            <b>{e.degree}</b>
                            <span>{[e.institution, e.period].filter(Boolean).join(' · ')}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {resume.languages.length > 0 && (
                    <div>
                      <h3>{t.languages}</h3>
                      <ul>
                        {resume.languages.map((l) => (
                          <li key={l.id}>
                            <b>{l.language}</b>
                            <span>{l.level}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </Reveal>
            </div>
          </section>
        )}

        <section className="ab-cta">
          <div className="ab-wrap">
            <Reveal enabled={reveal}>
              <h2>{t.ctaTitle}</h2>
              <p>{t.ctaText}</p>
              <a className="ab-btn" href={`mailto:${CONTACT_EMAIL}`} target="_top">
                {t.contact}
              </a>
            </Reveal>
          </div>
        </section>
      </main>

      {!embed && (
        <footer className="ab-footer">
          © {new Date().getFullYear()} Sovereign Cyber LLC
        </footer>
      )}
    </div>
  );
}
