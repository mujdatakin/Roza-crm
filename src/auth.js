// Yetki ara katmanları
function requireLogin(req, res, next) {
  if (!req.user) {
    if (req.accepts(['html', 'json']) === 'json') return res.status(401).json({ error: 'Oturum gerekli' });
    return res.redirect('/login');
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (req.user.role !== 'admin') {
    return res.status(403).render('error', { title: 'Yetkisiz', message: 'Bu sayfa yalnızca yöneticiler içindir.' });
  }
  next();
}

const isAdmin = (user) => user && user.role === 'admin';

module.exports = { requireLogin, requireAdmin, isAdmin };
