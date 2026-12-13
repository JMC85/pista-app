const { getCreditStatus } = require('./_rateLimit');

const ALLOWED_ORIGIN = 'https://pista-app-seven.vercel.app';

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin === ALLOWED_ORIGIN) res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Pista-Client');
}

module.exports = async (req, res) => {
  setCors(req, res);
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return res.status(405).json({ error: 'Método no permitido.' });
  }

  try {
    const status = await getCreditStatus(req);
    return res.status(200).json({
      usage: {
        plan: status.plan,
        used: status.used,
        limit: status.limit,
        remaining: status.remaining,
        globalRemaining: status.globalRemaining,
        resetAt: status.resetAt
      }
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      error: err.message || 'No se pudo consultar el saldo de créditos.'
    });
  }
};
