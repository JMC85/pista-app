const { checkAndIncrement } = require('./_rateLimit');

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
  if (limit.reason === 'ip_limit') return 'Esta conexión alcanzó el límite de uso compartido de hoy. Probá desde otra conexión o después del reinicio.';
  return `Llegaste al límite de ${limit.limit} créditos de hoy. Volvé mañana.`;
}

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

module.exports = async (req, res) => {
  setCors(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  try {
    const q = (req.query.q || '').trim();

    if (!q) {
      return res.status(400).json({
        error: 'Falta el parámetro de búsqueda.'
      });
    }

    const API_KEY = process.env.YOUTUBE_API_KEY;

    if (!API_KEY) {
      return res.status(500).json({
        error: 'El servidor no tiene configurada la clave de YouTube.'
      });
    }

    // La primera página consume un crédito; la segunda se reserva solo si se solicita.
    let limit = await checkAndIncrement(req);
    if (!limit.allowed) {
      return res.status(429).json({
        error: limitMessage(limit),
        usage: usagePayload(limit)
      });
    }

    // Buscar únicamente videos publicados durante los últimos 12 meses,
    // ordenados desde el más reciente. Así evitamos canales inactivos.
    const publishedAfter = new Date();
    publishedAfter.setUTCFullYear(publishedAfter.getUTCFullYear() - 1);

    // Primera página de 50 videos. Si después de aplicar los filtros
    // todavía hay menos de 25 canales, consultamos una segunda página.
    const items = [];
    let nextPageToken = null;

    for (let page = 0; page < 2; page++) {
      if (page === 1) {
        const secondPageLimit = await checkAndIncrement(req);
        if (!secondPageLimit.allowed) break;
        limit = secondPageLimit;
      }

      const pageTokenParam = nextPageToken
        ? `&pageToken=${encodeURIComponent(nextPageToken)}`
        : '';

      const searchUrl =
        `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=date&maxResults=50&publishedAfter=${encodeURIComponent(publishedAfter.toISOString())}&relevanceLanguage=es&q=${encodeURIComponent(q)}${pageTokenParam}&key=${API_KEY}`;

      const searchRes = await fetch(searchUrl);
      const searchData = await searchRes.json();

      if (searchData.error) {
        const reason = searchData.error.errors?.[0]?.reason;

        // Si falla la segunda página, conservamos los resultados de la
        // primera. Una falla de paginación no debe romper toda la búsqueda.
        if (page === 1 && items.length > 0) {
          break;
        }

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

      items.push(...(searchData.items || []));
      nextPageToken = searchData.nextPageToken || null;

      // Consultar como máximo dos páginas; si YouTube no ofrece
      // una página siguiente, terminamos antes.
      if (page === 1 || !nextPageToken) {
        break;
      }
    }

    if (items.length === 0) {
      return res.status(200).json({
        channels: [],
        remaining: limit.remaining,
        premium: limit.premium,
        usage: usagePayload(limit)
      });
    }

    const videoIds = items
      .map(it => it.id?.videoId)
      .filter(Boolean)
      .join(',');

    if (!videoIds) {
      return res.status(200).json({
        channels: [],
        remaining: limit.remaining,
        premium: limit.premium
      });
    }

    // videos.list admite hasta 50 IDs por solicitud. Como ahora podemos
    // reunir hasta 100 videos, los consultamos en bloques de 50.
    const videoIdList = videoIds.split(',');
    const videoItems = [];

    for (let i = 0; i < videoIdList.length; i += 50) {
      const batchIds = videoIdList.slice(i, i + 50).join(',');
      const videosUrl =
        `https://www.googleapis.com/youtube/v3/videos?part=statistics,snippet&id=${batchIds}&key=${API_KEY}`;

      const videosRes = await fetch(videosUrl);
      const videosData = await videosRes.json();

      if (videosData.error) {
        return res.status(500).json({
          error: videosData.error.message
        });
      }

      videoItems.push(...(videosData.items || []));
    }

    // Conservamos todos los videos recuperados por canal para evaluar
    // rendimiento típico y consistencia, sin realizar consultas adicionales.
    const channelDataById = {};

    videoItems.forEach(v => {
      const channelId = v.snippet?.channelId;
      if (!channelId) return;

      const views = parseInt(v.statistics?.viewCount || '0', 10);
      const publishedAt = v.snippet.publishedAt;
      const thumbnails = v.snippet.thumbnails || {};
      const video = {
        videoId: v.id,
        title: v.snippet.title,
        views,
        thumb: thumbnails.medium?.url || thumbnails.default?.url || '',
        publishedAt
      };

      if (!channelDataById[channelId]) {
        channelDataById[channelId] = {
          videos: [],
          bestVideo: video,
          latestPublishedAt: publishedAt
        };
      }

      const channelData = channelDataById[channelId];
      channelData.videos.push(video);

      if (new Date(publishedAt) > new Date(channelData.latestPublishedAt)) {
        channelData.latestPublishedAt = publishedAt;
      }

      if (views > channelData.bestVideo.views) {
        channelData.bestVideo = video;
      }
    });

    const channelIds = Object.keys(channelDataById);

    if (channelIds.length === 0) {
      return res.status(200).json({
        channels: [],
        remaining: limit.remaining,
        premium: limit.premium
      });
    }

    // channels.list también admite hasta 50 IDs por solicitud.
    const channelItems = [];

    for (let i = 0; i < channelIds.length; i += 50) {
      const batchIds = channelIds.slice(i, i + 50).join(',');
      const channelsUrl =
        `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${batchIds}&key=${API_KEY}`;

      const channelsRes = await fetch(channelsUrl);
      const channelsData = await channelsRes.json();

      if (channelsData.error) {
        return res.status(500).json({
          error: channelsData.error.message
        });
      }

      channelItems.push(...(channelsData.items || []));
    }

    function median(values) {
      const sorted = [...values].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return sorted.length % 2
        ? sorted[middle]
        : (sorted[middle - 1] + sorted[middle]) / 2;
    }

    const channels = channelItems
      .map(ch => {
        const subs = ch.statistics.hiddenSubscriberCount
          ? null
          : parseInt(ch.statistics.subscriberCount || '0', 10);

        const channelData = channelDataById[ch.id];
        if (!channelData || channelData.videos.length === 0) return null;

        const video = channelData.bestVideo;
        const videoViews = channelData.videos.map(item => item.views);
        const medianViews = median(videoViews);
        const ratio = subs && subs > 0 ? video.views / subs : null;
        const medianRatio = subs && subs > 0 ? medianViews / subs : null;
        const consistencyCount = subs && subs > 0
          ? channelData.videos.filter(item => item.views >= subs).length
          : 0;
        const videosAnalyzed = channelData.videos.length;
        const consistencyPercent = videosAnalyzed > 0
          ? Math.round((consistencyCount / videosAnalyzed) * 100)
          : 0;

        // Clasificamos el patrón observado sin presentarlo como una
        // predicción. Un canal con pocos videos puede ser un hallazgo,
        // pero no debe confundirse con rendimiento repetible.
        let performancePattern = 'isolated';
        let performanceLabel = 'Hallazgo puntual';

        if (videosAnalyzed >= 5 && consistencyPercent >= 60) {
          performancePattern = 'consistent';
          performanceLabel = 'Rendimiento consistente';
        } else if (videosAnalyzed >= 3 && consistencyPercent >= 40) {
          performancePattern = 'repeated';
          performanceLabel = 'Señales repetidas';
        }

        const sampleLabel = videosAnalyzed >= 5
          ? 'Muestra más amplia'
          : videosAnalyzed >= 3
            ? 'Muestra pequeña'
            : 'Muestra muy pequeña';

        return {
          channelId: ch.id,
          channelTitle: ch.snippet.title,
          channelThumb: ch.snippet.thumbnails.default?.url || '',
          subscribers: subs,
          video,
          latestPublishedAt: channelData.latestPublishedAt,
          // ratio se conserva para compatibilidad con consumidores anteriores.
          ratio,
          medianViews,
          medianRatio,
          consistencyCount,
          consistencyPercent,
          videosAnalyzed,
          performancePattern,
          performanceLabel,
          sampleLabel
        };
      })
      .filter(ch =>
        ch !== null &&
        ch.subscribers !== null &&
        ch.subscribers >= 100 &&
        ch.subscribers < 50000 &&
        ch.ratio !== null &&
        ch.ratio >= 1.0
      )
      // Priorizamos primero los patrones repetibles. Los hallazgos puntuales
      // siguen apareciendo, pero quedan diferenciados y debajo de señales
      // respaldadas por más videos de la muestra.
      .sort((a, b) => {
        const patternRank = { consistent: 3, repeated: 2, isolated: 1 };
        return (patternRank[b.performancePattern] - patternRank[a.performancePattern]) ||
          (b.medianRatio - a.medianRatio) ||
          (b.consistencyPercent - a.consistencyPercent) ||
          (b.videosAnalyzed - a.videosAnalyzed) ||
          (new Date(b.latestPublishedAt) - new Date(a.latestPublishedAt));
      })
      .slice(0, 25);

    return res.status(200).json({
      channels,
      remaining: limit.remaining,
      premium: limit.premium,
      usage: usagePayload(limit)
    });

  } catch (err) {
    return res.status(err.statusCode || 500).json({
      error: err.message
    });
  }
};
