// Yetki ara katmanları
const { isAdmin, canDistribute } = require('./access');

function requireLogin(req, res, next) {
  if (!req.user) {
    if (req.accepts(['html', 'json']) === 'json') return res.status(401).json({ error: 'Oturum gerekli' });
    return res.redirect('/login');
  }
  next();
}

const forbid = (res, message) => res.status(403).render('error', { title: 'Yetkisiz', message });

function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (!isAdmin(req.user)) return forbid(res, 'Bu sayfa yalnızca genel yöneticiler içindir.');
  next();
}

// Genel yönetici veya şube müdürü
function requireDistributor(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (!canDistribute(req.user)) return forbid(res, 'Bu sayfa yalnızca yönetici ve şube müdürleri içindir.');
  next();
}

module.exports = { requireLogin, requireAdmin, requireDistributor, isAdmin, forbid };
