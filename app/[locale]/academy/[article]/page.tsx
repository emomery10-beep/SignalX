import type { Metadata } from "next";
import { notFound } from "next/navigation";
import ArticlePage, { buildArticleMetadata } from "@/app/academy/[article]/ArticlePage";
import { PREFIXED_LOCALES, type Locale } from "@/lib/i18n-locale";

interface Props {
  params: { locale: string; article: string };
}

// Translated articles, cached per locale. middleware.ts leaves these paths alone
// (isAcademyArticlePath) so the locale comes from the URL segment.
export function generateStaticParams(): { locale: string; article: string }[] {
  return [];
}

const isLocale = (l: string): l is Locale => (PREFIXED_LOCALES as string[]).includes(l);

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return isLocale(params.locale) ? buildArticleMetadata(params.article, params.locale) : {};
}

export default function Page({ params }: Props) {
  if (!isLocale(params.locale)) notFound();
  return <ArticlePage slug={params.article} locale={params.locale} />;
}
