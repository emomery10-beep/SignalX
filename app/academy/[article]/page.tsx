import type { Metadata } from "next";
import ArticlePage, { buildArticleMetadata } from "./ArticlePage";

interface Props {
  params: { article: string };
}

// Rendered on first visit, then cached until the next deployment. Not prebuilt:
// ~12,000 article/locale pages would exhaust the build machine.
export function generateStaticParams(): { article: string }[] {
  return [];
}

export function generateMetadata({ params }: Props): Promise<Metadata> {
  return buildArticleMetadata(params.article, "en");
}

export default function Page({ params }: Props) {
  return <ArticlePage slug={params.article} locale="en" />;
}
