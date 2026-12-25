// app/sitemap.ts
// AskBiz sitemap — single flat file with all URLs
// Switched from sitemap index (generateSitemaps) to flat file so Google
// picks up every URL in a single fetch without needing to crawl sub-sitemaps

export const revalidate = 3600 // Hourly: regenerating per request re-read every article body from Supabase for each crawler hit

import type { MetadataRoute } from "next";
import { createClient } from '@supabase/supabase-js'
import { getAllPosts } from "@/lib/blog-content";
import { slugifyCluster, buildSidebarTree, getClusterCounts } from "@/lib/blog-taxonomy";
import { HELP_ARTICLES, HELP_TOPICS } from "@/lib/help-content";
import { POLICY_ARTICLES } from "@/lib/rules-content";
import { getAllArticles as getTransparencyArticles } from "@/lib/transparency-content";
import { academyArticles, academyCategories } from "@/lib/academy-content";
import { getAllHowTo, getAllTranslate } from "@/lib/seo-content";
import { COUNTRY_HUBS } from "@/lib/country-hub-content";
import { RESEARCH_PAPERS } from "@/lib/research-papers";
import { DEMO_MARKETS } from "@/lib/demo-markets";
import { SECTORS } from "@/lib/pos-sectors";
import { POS_FEATURES } from "@/lib/pos-features";
import { LEARNING_PATHS } from "@/lib/learning-paths-content";
import { STATIC_LOCALE_SEO_SLUGS, READY_SEO_LOCALES } from "@/lib/seo-i18n-slugs";
import { localePath, PREFIXED_LOCALES, ACTIVE_LOCALES } from "@/lib/i18n-locale";
import { getLocalizedSlug } from "@/lib/academy-i18n-loader";
import { slugMap as slugMapEs } from "@/lib/academy-slugs/es";
import { slugMap as slugMapFr } from "@/lib/academy-slugs/fr";
import { slugMap as slugMapDe } from "@/lib/academy-slugs/de";
import { slugMap as slugMapNl } from "@/lib/academy-slugs/nl";
import { slugMap as slugMapAr } from "@/lib/academy-slugs/ar";
import { slugMap as slugMapSw } from "@/lib/academy-slugs/sw";
import { slugMap as slugMapSo } from "@/lib/academy-slugs/so";

const base = "https://askbiz.co";

// Locale-specific slug registries — maps English slugs to their translated equivalents
const localeSlugMaps: Record<string, Record<string, string>> = {
  es: slugMapEs,
  fr: slugMapFr,
  de: slugMapDe,
  nl: slugMapNl,
  ar: slugMapAr,
  sw: slugMapSw,
  so: slugMapSo,
};

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date().toISOString();

  // Deterministic hash → unique date spread across the past 365 days
  function hashModifiedDate(slug: string, baseDate?: string): string {
    let hash = 5381
    const str = slug + (baseDate || '')
    for (let i = 0; i < str.length; i++) {
      hash = ((hash << 5) + hash) + str.charCodeAt(i)
      hash = hash & hash // Convert to 32-bit int
    }
    const daysAgo = Math.abs(hash) % 365
    const d = new Date()
    d.setDate(d.getDate() - daysAgo)
    // Return a date between 1 day ago and 365 days ago
    return d.toISOString()
  }

  const { COMPARISONS } = await import("@/lib/comparisons-content");
  const { INTEGRATIONS } = await import("@/lib/integrations-content");
  const { USE_CASES } = await import("@/lib/use-cases-content");
  const { CASE_STUDIES } = await import("@/lib/case-studies-content");

  const staticPosts = getAllPosts();
  const staticSlugs = new Set(staticPosts.map(p => p.slug))

  // Fetch agent-published blog posts from DB (not covered by static batches)
  let dbPosts: { slug: string; publishDate?: string }[] = []
  try {
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
    const { data } = await supabase
      .from('agent_content')
      .select('slug:content->>slug, publishDate:content->>publishDate, created_at') // only the fields used — not the whole article body
      .eq('type', 'blog')
      .eq('status', 'published')
      .order('created_at', { ascending: false })

    dbPosts = (data || [])
      .map((row: any) => ({
        slug: row.slug as string,
        publishDate: row.publishDate || row.created_at?.slice(0, 10),
      }))
      .filter(p => p.slug && !staticSlugs.has(p.slug))
  } catch {
    // silently skip if DB unreachable at build time
  }

  const posts = staticPosts;

  // Every cluster now gets a real hub page (app/blog/topic/[cluster]), not
  // just the 3 Global Trade Intelligence ones — and every region/industry
  // rollup (app/blog/group/[group]) that actually has posts in it gets one too.
  const clusterSlugs = Object.keys(getClusterCounts(staticPosts)).map(slugifyCluster);
  const sidebarTree = buildSidebarTree(getClusterCounts(staticPosts));
  const groupSlugs = new Set<string>();
  for (const node of sidebarTree) {
    if (node.type !== 'group') continue;
    if (node.linkable) groupSlugs.add(node.key);
    for (const child of node.children) {
      if (child.type === 'subgroup') groupSlugs.add(child.key);
    }
  }

  return [
    // ── CORE: landing pages, tools, comparisons, integrations, case studies ──
    { url: base,                                                  lastModified: now, changeFrequency: "weekly",  priority: 1.0 },
    // Localized homepages — self-canonicalizing hreflang variants of the root
    ...(['es', 'fr', 'de', 'nl', 'ar', 'sw', 'so'] as const).map(l => ({ url: `${base}/${l}`, lastModified: now, changeFrequency: "weekly" as const, priority: 0.9 })),
    { url: `${base}/pricing`,                                    lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/point-of-sale`,                              lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/pos-preview`,                                lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    // Per-country live-demo pages (app/demo/[country])
    ...DEMO_MARKETS.map(m => ({ url: `${base}/demo/${m.slug}`,   lastModified: now, changeFrequency: "monthly" as const, priority: 0.8 })),
    ...SECTORS.map(s => ({ url: `${base}/point-of-sale/${s.id}`,  lastModified: now, changeFrequency: "monthly" as const, priority: 0.8 })),
    ...POS_FEATURES.map(f => ({ url: `${base}/point-of-sale/feature/${f.slug}`, lastModified: now, changeFrequency: "monthly" as const, priority: 0.7 })),
    { url: `${base}/compare`,                                     lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/changelog`,                                  lastModified: now, changeFrequency: "weekly",  priority: 0.6 },
    { url: `${base}/developers`,                                 lastModified: now, changeFrequency: "monthly", priority: 0.6 },
    { url: `${base}/privacy`,                                    lastModified: now, changeFrequency: "monthly", priority: 0.5 },
    { url: `${base}/terms`,                                      lastModified: now, changeFrequency: "monthly", priority: 0.5 },
    { url: `${base}/dpa`,                                        lastModified: now, changeFrequency: "monthly", priority: 0.5 },
    { url: `${base}/search`,                                     lastModified: now, changeFrequency: "monthly", priority: 0.7 },
    { url: `${base}/benchmarks`,                                 lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/research`,                                   lastModified: now, changeFrequency: "monthly", priority: 0.7 },
    ...RESEARCH_PAPERS.map(p => ({ url: `${base}/research/${p.slug}`, lastModified: now, changeFrequency: "monthly" as const, priority: 0.7 })),
    // SEO landing pages
    { url: `${base}/free-mpesa-pos`,                             lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/mobile-pos-kenya`,                           lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/mobile-pos-somalia`,                         lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-pos-nigeria`,                           lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-pos-uganda`,                            lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-pos-ghana`,                             lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-pos-tanzania`,                          lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/pos-for-market-vendors`,                     lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    // Kenya/Africa category landing pages (sell.ke competitive-gap cluster)
    { url: `${base}/pos-system-kenya`,                           lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/pos-system-africa`,                          lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/best-pos-kenya`,                             lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/retail-pos-kenya`,                           lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/supermarket-pos-kenya`,                      lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/pharmacy-pos-kenya`,                         lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/restaurant-pos-kenya`,                       lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/cloud-pos-kenya`,                            lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/offline-pos-kenya`,                          lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/kra-etims-pos`,                              lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/mpesa-pos-integration`,                      lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/ecommerce-pos-kenya`,                        lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/inventory-management-kenya`,                 lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    // Real per-locale static variants of the 13 pages above (app/[locale]/[seoSlug]).
    // READY_SEO_LOCALES gates this — Somali is excluded until its translation
    // file is verified, so the sitemap never lists a URL that would 404.
    ...READY_SEO_LOCALES.flatMap(l => STATIC_LOCALE_SEO_SLUGS.map(slug => ({
      url: `${base}/${l}/${slug}`, lastModified: now, changeFrequency: "monthly" as const, priority: 0.7,
    }))),
    { url: `${base}/utauza`,                                     lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/app-ya-duka`,                                lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/bloomberg-alternative`,                      lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/ai-business-analytics`,                      lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/analyse-sales-data`,                         lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/business-intelligence-for-small-business`,   lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/stock-management-analytics`,                 lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/profit-margin-calculator`,                   lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    // Free tools
    { url: `${base}/free-tools`,                                 lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-tools/landed-cost-calculator`,          lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-tools/fx-risk-modeller`,                lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-tools/vat-calculator`,                  lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-tools/profit-margin-calculator`,        lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-tools/cogs-calculator`,                 lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/free-tools/break-even-calculator`,           lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    // Comparisons
    { url: `${base}/vs`,                                         lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    ...COMPARISONS.map(c => ({ url: `${base}/vs/${c.slug}`,      lastModified: now, changeFrequency: "monthly" as const, priority: 0.8 })),
    // Integrations
    { url: `${base}/integrations`,                               lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    ...INTEGRATIONS.map(i => ({ url: `${base}/integrations/${i.slug}`, lastModified: now, changeFrequency: "monthly" as const, priority: 0.8 })),
    // Use cases
    ...USE_CASES.map(u => ({ url: `${base}/for/${u.slug}`,      lastModified: now, changeFrequency: "monthly" as const, priority: 0.8 })),
    // Case studies
    { url: `${base}/case-studies`,                               lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    ...CASE_STUDIES.map(cs => ({ url: `${base}/case-studies/${cs.slug}`, lastModified: new Date(cs.publishDate).toISOString(), changeFrequency: "monthly" as const, priority: 0.8 })),

    // ── BLOG: all blog posts ────────────────────────────────────────────────────
    { url: `${base}/blog`, lastModified: now, changeFrequency: "daily", priority: 0.8 },
    // Cluster hub pages — hub-and-spoke: every article links back to its
    // cluster's hub, and the hub links out to all of them.
    ...clusterSlugs.map((slug) => ({
      url: `${base}/blog/topic/${slug}`, lastModified: now, changeFrequency: "monthly" as const, priority: 0.75,
    })),
    // Region/industry rollup hub pages (e.g. /blog/group/asean) — the
    // consolidated entry point for clusters too thin to rank alone.
    ...Array.from(groupSlugs).map((slug) => ({
      url: `${base}/blog/group/${slug}`, lastModified: now, changeFrequency: "monthly" as const, priority: 0.7,
    })),
    ...posts.map((post) => ({
      url: `${base}/blog/${post.slug}`,
      lastModified: hashModifiedDate(post.slug, post.publishDate),
      changeFrequency: "monthly" as const,
      priority: (post as { pillar?: string }).pillar === 'Operator Playbook' ? 0.8 : 0.7,
    })),
    // Agent-published blog posts (approved via admin panel, stored in Supabase)
    ...dbPosts.map((post) => ({
      url: `${base}/blog/${post.slug}`,
      lastModified: post.publishDate ? new Date(post.publishDate).toISOString() : now,
      changeFrequency: "monthly" as const,
      priority: 0.7,
    })),

    // ── ACADEMY: categories + articles + learning paths ──────────────────────────
    { url: `${base}/academy`,                lastModified: now, changeFrequency: "weekly",  priority: 0.9 },
    { url: `${base}/academy/learning-paths`, lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    ...LEARNING_PATHS.map(lp => ({ url: `${base}/academy/learning-paths/${lp.id}`, lastModified: now, changeFrequency: "monthly" as const, priority: 0.7 })),
    // Localized learning-path variants — self-canonicalizing hreflang variants,
    // same flat-entry-per-locale pattern as the localized homepages above.
    ...LEARNING_PATHS.flatMap(lp => PREFIXED_LOCALES.map(l => ({
      url: `${base}${localePath(`/academy/learning-paths/${lp.id}`, l)}`,
      lastModified: now,
      changeFrequency: "monthly" as const,
      priority: 0.6,
    }))),
    { url: `${base}/academy/learning-askbiz`, lastModified: now, changeFrequency: "monthly", priority: 0.9 },
    { url: `${base}/academy/checklists`,     lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    ...academyCategories.map((cat) => ({
      url: `${base}/academy/category/${cat.slug}`,
      lastModified: now,
      changeFrequency: "weekly" as const,
      priority: 0.8,
    })),
    // Localized category variants (same pattern as above)
    ...academyCategories.flatMap((cat) => PREFIXED_LOCALES.map(l => ({
      url: `${base}${localePath(`/academy/category/${cat.slug}`, l)}`,
      lastModified: now,
      changeFrequency: "weekly" as const,
      priority: 0.7,
    }))),
    ...academyArticles.map((article) => ({
      url: `${base}/academy/${article.slug}`,
      lastModified: hashModifiedDate(article.slug),
      changeFrequency: "monthly" as const,
      priority: article.difficulty === "Beginner" ? 0.8 : 0.7,
    })),
    // Localized article variants with translated slugs (middleware-routed, no locale prefix)
    ...academyArticles.flatMap((article) =>
      Object.entries(localeSlugMaps)
        .map(([locale, slugMap]) => {
          const translatedSlug = slugMap[article.slug];
          // Only generate URL if this article has a translation for this locale
          if (!translatedSlug) return null;
          return {
            url: `${base}/academy/${translatedSlug}`,
            lastModified: hashModifiedDate(article.slug),
            changeFrequency: "monthly" as const,
            priority: 0.6,
          };
        })
        .filter((entry): entry is MetadataRoute.Sitemap[number] => entry !== null)
    ),

    // ── HELP: topics + articles ──────────────────────────────────────────────────
    { url: `${base}/help`,          lastModified: now, changeFrequency: "weekly", priority: 0.9 },
    { url: `${base}/help/faq`,      lastModified: now, changeFrequency: "weekly", priority: 0.9 },
    { url: `${base}/help/glossary`, lastModified: now, changeFrequency: "weekly", priority: 0.8 },
    { url: `${base}/glossary`,      lastModified: now, changeFrequency: "weekly", priority: 0.9 },
    ...HELP_TOPICS.map((topic) => ({
      url: `${base}/help/topic/${topic.slug}`,
      lastModified: now,
      changeFrequency: "weekly" as const,
      priority: 0.8,
    })),
    ...HELP_ARTICLES.map((article) => ({
      url: `${base}/help/${article.slug}`,
      lastModified: hashModifiedDate(article.slug, article.lastUpdated),
      changeFrequency: "monthly" as const,
      priority: article.popular ? 0.8 : 0.6,
    })),

    // ── CONTENT: how-to, translate, rules, transparency ──────────────────────────
    { url: `${base}/how-to`,       lastModified: now, changeFrequency: "weekly",  priority: 0.8 },
    { url: `${base}/translate`,    lastModified: now, changeFrequency: "weekly",  priority: 0.8 },
    { url: `${base}/rules`,        lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    { url: `${base}/transparency`, lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    ...getAllHowTo().map((entry) => ({
      url: `${base}/how-to/${entry.slug}`,
      lastModified: now,
      changeFrequency: "monthly" as const,
      priority: 0.7,
    })),
    ...getAllTranslate().map((entry) => ({
      url: `${base}/translate/${entry.slug}`,
      lastModified: now,
      changeFrequency: "monthly" as const,
      priority: 0.7,
    })),
    ...POLICY_ARTICLES.map((article) => ({
      url: `${base}/rules/${article.slug}`,
      lastModified: new Date(article.lastUpdated).toISOString(),
      changeFrequency: "monthly" as const,
      priority: 0.7,
    })),
    ...getTransparencyArticles().map((article) => ({
      url: `${base}/transparency/${article.slug}`,
      lastModified: new Date(article.lastUpdated).toISOString(),
      changeFrequency: "monthly" as const,
      priority: 0.7,
    })),

    // ── COUNTRIES: business intelligence country hub pages ──────────────────────
    { url: `${base}/business-intelligence`, lastModified: now, changeFrequency: "monthly", priority: 0.8 },
    ...COUNTRY_HUBS.map((hub) => ({
      url: `${base}/business-intelligence/${hub.slug}`,
      lastModified: now,
      changeFrequency: "monthly" as const,
      priority: 0.7,
    })),
  ];
}
