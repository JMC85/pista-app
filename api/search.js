const { checkAndIncrement } = require('./_rateLimit');

const ALLOWED_ORIGIN = 'https://pista-app-seven.vercel.app';

function setCors(req, res) {
  const origin = req.headers.origin;

  if (origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  }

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
  return limit.reason === 'global_limit'
    ? 'Pista alcanzó el límite operativo diario. Volvé a probar después del reinicio.'
    : `Llegaste al límite de ${limit.limit} créditos de hoy. Volvé mañana.`;
}

module.exports = async (req, res) => {
  setCors(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  try {
    const q = (req.query.q || '').trim();

    if (!q) {
      return res.status(400).json({ error: 'Falta el parámetro de búsqueda.' });
    }

    const API_KEY = process.env.YOUTUBE_API_KEY;
    if (!API_KEY) {
      return res.status(500).json({
        error: 'El servidor no tiene configurada la clave de YouTube.'
      });
    }

    const order = req.query.order === 'date' ? 'date' : 'relevance';

    // Un crédito equivale a una llamada real a search.list.
    const limit = await checkAndIncrement(req);
    if (!limit.allowed) {
      return res.status(429).json({
        error: limitMessage(limit),
        usage: usagePayload(limit)
      });
    }

    const searchUrl =
      `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=${order}&maxResults=25&relevanceLanguage=es&q=${encodeURIComponent(q)}&key=${API_KEY}`;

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

      return res.status(500).json({
        error: searchData.error.message,
        usage: usagePayload(limit)
      });
    }

    const items = searchData.items || [];
    if (items.length === 0) {
      return res.status(200).json({
        totalResults: 0,
        videos: [],
        remaining: limit.remaining,
        premium: limit.premium,
        usage: usagePayload(limit)
      });
    }

    const ids = items.map(item => item.id.videoId).filter(Boolean).join(',');
    const statsUrl =
      `https://www.googleapis.com/youtube/v3/videos?part=statistics,snippet&id=${ids}&key=${API_KEY}`;

    const statsRes = await fetch(statsUrl);
    const statsData = await statsRes.json();

    if (statsData.error) {
      return res.status(500).json({
        error: statsData.error.message,
        usage: usagePayload(limit)
      });
    }

    const videos = (statsData.items || []).map(video => ({
      id: video.id,
      title: video.snippet.title,
      channel: video.snippet.channelTitle,
      thumb: video.snippet.thumbnails.medium?.url ||
        video.snippet.thumbnails.default?.url,
      publishedAt: video.snippet.publishedAt,
      views: parseInt(video.statistics.viewCount || '0', 10),
      tags: video.snippet.tags || []
    }));

    return res.status(200).json({
      totalResults: searchData.pageInfo?.totalResults || items.length,
      videos,
      remaining: limit.remaining,
      premium: limit.premium,
      usage: usagePayload(limit)
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message });
  }
};
