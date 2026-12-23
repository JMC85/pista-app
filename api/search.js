const { checkAndIncrement } = require('./_rateLimit');

const ALLOWED_ORIGIN = 'https://pista-app-seven.vercel.app';

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin === ALLOWED_ORIGIN) res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Pista-Client');
}

function usagePayload(limit) {
  return {
    plan: limit.plan,
    used: limit.used,
    limit: limit.limit,
    remaining: limit.remaining,
    globalRemaining: limit.globalRemaining,
    resetAt: limit.resetAt
  };
}

function limitMessage(limit) {
  if (limit.reason === 'global_limit') return 'Pista alcanzó el límite operativo diario. Volvé a probar después del reinicio.';
  if (limit.reason === 'ip_limit') return 'Esta conexión alcanzó el límite de uso compartido de hoy. Probá de nuevo después del reinicio.';
  return `Llegaste al límite de ${limit.limit} créditos de hoy. Volvé mañana.`;
}

function durationInSeconds(isoDuration) {
  const match = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(isoDuration || '');
  if (!match) return 0;
  return (Number(match[1] || 0) * 86400) +
    (Number(match[2] || 0) * 3600) +
    (Number(match[3] || 0) * 60) +
    Number(match[4] || 0);
}

module.exports = async (req, res) => {
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    const q = (req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'Falta el parámetro de búsqueda.' });

    const API_KEY = process.env.YOUTUBE_API_KEY;
    if (!API_KEY) return res.status(500).json({ error: 'El servidor no tiene configurada la clave de YouTube.' });

    const allowedOrders = ['relevance', 'date', 'viewCount'];
    const order = allowedOrders.includes(req.query.order) ? req.query.order : 'relevance';

    // Una búsqueda iniciada por el usuario consume un crédito.
    const limit = await checkAndIncrement(req);
    if (!limit.allowed) {
      return res.status(429).json({ error: limitMessage(limit), usage: usagePayload(limit) });
    }

    const publishedAfter = new Date();
    publishedAfter.setUTCFullYear(publishedAfter.getUTCFullYear() - 1);

    const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
    searchUrl.search = new URLSearchParams({
      part: 'snippet',
      type: 'video',
      order,
      maxResults: '20',
      publishedAfter: publishedAfter.toISOString(),
      relevanceLanguage: 'es',
      q,
      key: API_KEY
    }).toString();

    const searchRes = await fetch(searchUrl);
    const searchData = await searchRes.json();

    if (searchData.error) {
      const reason = searchData.error.errors?.[0]?.reason;
      if (reason === 'quotaExceeded') {
        return res.status(429).json({
          error: 'YouTube alcanzó su cuota diaria. Probá de nuevo después del reinicio.',
          usage: usagePayload(limit)
        });
      }
      return res.status(500).json({ error: searchData.error.message, usage: usagePayload(limit) });
    }

    const searchItems = searchData.items || [];
    if (!searchItems.length) {
      return res.status(200).json({
        totalResults: 0, videos: [], usage: usagePayload(limit)
      });
    }

    const ids = searchItems.map(item => item.id?.videoId).filter(Boolean);
    if (!ids.length) {
      return res.status(200).json({ totalResults: 0, videos: [], usage: usagePayload(limit) });
    }

    // videos.list agrega duración y visualizaciones sin una segunda búsqueda.
    const detailsUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
    detailsUrl.search = new URLSearchParams({
      part: 'snippet,statistics,contentDetails',
      id: ids.join(','),
      key: API_KEY
    }).toString();

    const detailsRes = await fetch(detailsUrl);
    const detailsData = await detailsRes.json();
    if (detailsData.error) {
      return res.status(500).json({ error: detailsData.error.message, usage: usagePayload(limit) });
    }

    const byId = new Map((detailsData.items || []).map(video => [video.id, video]));
    const videos = ids.map(id => byId.get(id)).filter(Boolean).map(video => ({
      id: video.id,
      title: video.snippet.title,
      channel: video.snippet.channelTitle,
      thumb: video.snippet.thumbnails.medium?.url || video.snippet.thumbnails.default?.url || '',
      publishedAt: video.snippet.publishedAt,
      views: Number.parseInt(video.statistics?.viewCount || '0', 10),
      durationSeconds: durationInSeconds(video.contentDetails?.duration)
    }));

    return res.status(200).json({
      totalResults: searchData.pageInfo?.totalResults || videos.length,
      videos,
      usage: usagePayload(limit)
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message });
  }
};
