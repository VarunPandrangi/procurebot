const express = require('express');
const router = express.Router();
const db = require('../models/Negotiation');
const generateNegotiationPDF = require('../utils/pdfGenerator');

// --- Input validation helpers ---
function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function sanitize(str, maxLen = 500) {
  if (!str || typeof str !== 'string') return '';
  return str.trim().slice(0, maxLen);
}

// Create a new negotiation
router.post('/', (req, res) => {
  const {
    name,
    buyer_email,
    supplier_email,
    target_details,
    dashboard_code,
    negotiation_mode
  } = req.body;

  // Validate required fields
  const cleanName = sanitize(name, 200);
  if (!cleanName) {
    return res.status(400).json({ error: "Negotiation name is required." });
  }

  const cleanBuyerEmail = sanitize(buyer_email, 254);
  if (cleanBuyerEmail && !isValidEmail(cleanBuyerEmail)) {
    return res.status(400).json({ error: "Invalid buyer email format." });
  }

  const cleanSupplierEmail = sanitize(supplier_email, 254);
  if (cleanSupplierEmail && !isValidEmail(cleanSupplierEmail)) {
    return res.status(400).json({ error: "Invalid supplier email format." });
  }

  const cleanDashboardCode = sanitize(dashboard_code, 100);
  const cleanMode = sanitize(negotiation_mode, 50);

  const stmt = db.prepare(`
    INSERT INTO negotiations
    (name, buyer_email, supplier_email, target_details, chat_history, status, created_at, updated_at, dashboard_code, negotiation_mode)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
  `);

  const now = new Date().toISOString();
  const emptyChat = JSON.stringify([]);

  stmt.run(
    cleanName,
    cleanBuyerEmail,
    cleanSupplierEmail,
    JSON.stringify(target_details || {}),
    emptyChat,
    now,
    now,
    cleanDashboardCode,
    cleanMode,
    function (err) {
      if (err) {
        return res.status(500).json({ error: "Failed to create negotiation" });
      }
      res.json({ id: this.lastID });
    }
  );
  stmt.finalize();
});

// Get a negotiation by ID
router.get('/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id) || id <= 0) {
    return res.status(400).json({ error: "Invalid negotiation ID." });
  }

  db.get(
    `SELECT * FROM negotiations WHERE id = ?`,
    [id],
    (err, row) => {
      if (err) {
        return res.status(500).json({ error: "Failed to fetch negotiation" });
      }
      if (!row) return res.status(404).json({ error: "Not found" });
      row.target_details = row.target_details ? JSON.parse(row.target_details) : {};
      row.chat_history = row.chat_history ? JSON.parse(row.chat_history) : [];
      res.json(row);
    }
  );
});

// Update negotiation (add chat message, update status)
router.put('/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id) || id <= 0) {
    return res.status(400).json({ error: "Invalid negotiation ID." });
  }

  const { chat_history, status } = req.body;
  const now = new Date().toISOString();
  const chat_history_json = JSON.stringify(chat_history);

  db.run(
    `UPDATE negotiations
     SET chat_history = ?, status = ?, updated_at = ?
     WHERE id = ?`,
    [chat_history_json, status, now, id],
    function (err) {
      if (err) {
        return res.status(500).json({ error: "Failed to update negotiation" });
      }
      res.json({ updated: true });
    }
  );
});

// PDF export
router.get('/:id/export-pdf', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id) || id <= 0) {
    return res.status(400).send("Invalid negotiation ID.");
  }

  db.get(
    `SELECT * FROM negotiations WHERE id = ?`,
    [id],
    async (err, row) => {
      if (err || !row) {
        res.status(404).send("Negotiation not found");
        return;
      }
      try {
        const negotiation = {
          ...row,
          target_details: row.target_details ? JSON.parse(row.target_details) : {},
          chat_history: row.chat_history ? JSON.parse(row.chat_history) : [],
          final_agreement_terms: row.final_agreement_terms
            ? JSON.parse(row.final_agreement_terms)
            : null
        };
        const pdfBuffer = await generateNegotiationPDF(negotiation);
        res.setHeader('Content-disposition', `inline; filename=negotiation_${negotiation.id}.pdf`);
        res.contentType("application/pdf");
        res.send(pdfBuffer);
      } catch (e) {
        res.status(500).send("Could not generate PDF: " + e.message);
      }
    }
  );
});

// List negotiations for a buyer (requires dashboard_code)
router.post('/by-buyer', (req, res) => {
  const email = sanitize(req.body.email, 254);
  const dashboard_code = sanitize(req.body.dashboard_code, 100);

  if (!email || !dashboard_code) {
    return res.status(400).json({ error: "Email and access code are required." });
  }

  db.all(
    `SELECT id, name, status, created_at, updated_at, target_details FROM negotiations WHERE buyer_email = ? AND dashboard_code = ? ORDER BY created_at DESC`,
    [email, dashboard_code],
    (err, rows) => {
      if (err) return res.status(500).json({ error: "Failed to fetch negotiations" });
      res.json(rows || []);
    }
  );
});

// Check if code exists for an email
router.get('/code-exists/:email', (req, res) => {
  const email = sanitize(req.params.email, 254);
  if (!email) {
    return res.status(400).json({ error: "Email is required." });
  }

  db.get(
    `SELECT dashboard_code FROM negotiations WHERE buyer_email = ? AND dashboard_code IS NOT NULL AND dashboard_code != "" LIMIT 1`,
    [email],
    (err, row) => {
      if (err) return res.status(500).json({ error: "Error during lookup." });
      res.json({ exists: !!row });
    }
  );
});

// Delete a negotiation (requires buyer email and dashboard code)
router.delete('/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id) || id <= 0) {
    return res.status(400).json({ error: "Invalid negotiation ID." });
  }

  const email = sanitize(req.body.email, 254);
  const dashboard_code = sanitize(req.body.dashboard_code, 100);

  if (!email || !dashboard_code) {
    return res.status(400).json({ error: "Email and access code are required." });
  }

  db.get(
    `SELECT id FROM negotiations WHERE id = ? AND buyer_email = ? AND dashboard_code = ?`,
    [id, email, dashboard_code],
    (err, row) => {
      if (err) {
        return res.status(500).json({ error: "Failed to verify negotiation" });
      }
      if (!row) {
        return res.status(403).json({ error: "Unauthorized or negotiation not found" });
      }

      db.run(
        `DELETE FROM negotiations WHERE id = ?`,
        [id],
        function (err) {
          if (err) {
            return res.status(500).json({ error: "Failed to delete negotiation" });
          }
          res.json({ deleted: true, id: id });
        }
      );
    }
  );
});

module.exports = router;
