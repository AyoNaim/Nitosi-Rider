import { Router } from 'express';
import { getAppBaseUrl } from '../config/env';
import { asyncHandler } from '../middleware/errorHandler';
import { listBusinesses } from '../services/searchService';

export const seoRouter = Router();

seoRouter.get('/robots.txt', (req, res) => {
  const baseUrl = getAppBaseUrl() || `${req.protocol}://${req.get('host')}`;
  res.type('text/plain').send(
    `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /merchant\nDisallow: /admin\nSitemap: ${baseUrl}/sitemap.xml\n`,
  );
});

seoRouter.get(
  '/sitemap.xml',
  asyncHandler(async (req, res) => {
    const baseUrl = getAppBaseUrl() || `${req.protocol}://${req.get('host')}`;
    const businesses = await listBusinesses({ verifiedOnly: true });

    const urls = [
      `${baseUrl}/`,
      `${baseUrl}/?view=pharmacies`,
      `${baseUrl}/?view=restaurants`,
      ...businesses.map((b) => `${baseUrl}/?business=${encodeURIComponent(b.slug)}`),
    ];

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (u) => `  <url>
    <loc>${u}</loc>
    <changefreq>daily</changefreq>
  </url>`,
  )
  .join('\n')}
</urlset>`;

    res.type('application/xml').send(xml);
  }),
);
