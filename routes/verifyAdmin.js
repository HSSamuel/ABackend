const verifyAdmin = (req, res, next) => {
  if (!req.user || !req.user.isAdmin) {
    return res.status(403).json({ message: "Access Denied. Admins only." });
  }
  next();
};

const verifyEditor = (req, res, next) => {
  if (!req.user || !req.user.isAdmin) {
    return res.status(403).json({ message: "Admin access required." });
  }
  if (!req.user.canEdit) {
    return res
      .status(403)
      .json({ message: "View Only: You do not have permission to edit." });
  }
  next();
};

verifyAdmin.verifyAdmin = verifyAdmin;
verifyAdmin.verifyEditor = verifyEditor;

module.exports = verifyAdmin;