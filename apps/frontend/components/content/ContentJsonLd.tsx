import type { SiteContent } from '@/lib/contentApi';
import { blogPostPath } from '@/lib/blogUtils';
import { buildImageObjectSchemaFromUrl } from '@/lib/buildImageObjectSchema';
import { getOrganizationSchemaIds } from '@/lib/organizationSchema';
import { getSiteUrl } from '@/lib/siteUrl';
import { toAbsoluteMediaUrl } from '@/lib/toAbsoluteMediaUrl';
import { plainTitle, metaDescriptionFromContent } from '@/lib/wpHtmlPrepare';

const SITE_URL = getSiteUrl();
const ORG_IDS = getOrganizationSchemaIds(SITE_URL);

type ContentJsonLdProps = {
  content: Pick<
    SiteContent,
    | 'title'
    | 'slug'
    | 'excerpt'
    | 'content'
    | 'featuredImage'
    | 'publishedAt'
    | 'updatedAt'
    | 'type'
    | 'schemaJson'
  >;
  breadcrumbs?: { label: string; href?: string }[];
};

export function ContentJsonLd({ content, breadcrumbs }: ContentJsonLdProps) {
  if (content.schemaJson && typeof content.schemaJson === 'object') {
    const yoastSchema = content.schemaJson as Record<string, unknown>;
    const withContext =
      yoastSchema['@context'] != null
        ? yoastSchema
        : { '@context': 'https://schema.org', ...yoastSchema };

    return (
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(withContext) }}
      />
    );
  }

  const title = plainTitle(content.title);
  const description = metaDescriptionFromContent(content.excerpt, content.content);
  const isArticle = content.type === 'post';
  const url = isArticle ? `${SITE_URL}${blogPostPath(content.slug)}` : `${SITE_URL}/${content.slug}`;
  const imageObject = buildImageObjectSchemaFromUrl(content.featuredImage ?? null, {
    name: title,
    caption: description,
    representativeOfPage: true,
  });
  const imageField = imageObject ?? (content.featuredImage ? toAbsoluteMediaUrl(content.featuredImage) : undefined);

  const graph: Record<string, unknown>[] = [
    {
      '@type': isArticle ? 'Article' : 'WebPage',
      '@id': `${url}#content`,
      url,
      name: title,
      headline: title,
      description,
      datePublished: content.publishedAt ?? undefined,
      dateModified: content.updatedAt ?? undefined,
      ...(imageField ? { image: imageField, primaryImageOfPage: imageObject ?? imageField } : {}),
      publisher: {
        '@id': ORG_IDS.organization,
        '@type': 'Organization',
        name: 'AR Group of Education',
        url: SITE_URL,
      },
      isPartOf: { '@id': ORG_IDS.website },
      mainEntityOfPage: { '@type': 'WebPage', '@id': url },
    },
  ];

  if (breadcrumbs?.length) {
    graph.push({
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_URL },
        ...breadcrumbs.map((b, i) => ({
          '@type': 'ListItem',
          position: i + 2,
          name: b.label,
          ...(b.href ? { item: `${SITE_URL}${b.href}` } : {}),
        })),
      ],
    });
  }

  const schema = { '@context': 'https://schema.org', '@graph': graph };

  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }}
    />
  );
}
