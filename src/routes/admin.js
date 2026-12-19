import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { dbQueries } from '../db.js';
import { config } from '../config.js';
import {
  authenticateAdmin,
  createSessionToken,
  requireAdminAuth,
  checkLoginRateLimit,
  recordLoginFailure,
  recordLoginSuccess,
  clientIp,
} from '../auth.js';
import { announcementUpload, syllabusUpload, answerKeyUpload } from '../upload.js';
import { broadcastNotification } from '../notifications.js';

export const adminRouter = Router();

// Bulk uploads set silent=true so subscribers are not sent one push per item.
function isSilent(req) {
  const v = req.body && req.body.silent;
  return v === true || v === 'true' || v === '1' || v === 'on';
}

// Log the cause server-side; the client only gets the generic message.
function serverError(res, message, err) {
  console.error(`[admin] ${message}`, err);
  return res.status(500).json({ error: message });
}

// Helper to safely delete an uploaded file without path traversal
function safeUnlink(relativeUrl) {
  if (!relativeUrl || typeof relativeUrl !== 'string') return;
  const filename = path.basename(relativeUrl);
  const fullPath = path.join(config.uploadsDir, filename);
  if (fs.existsSync(fullPath)) {
    try {
      fs.unlinkSync(fullPath);
    } catch (e) {
      console.warn('[upload cleanup error]', e.message);
    }
  }
}

// ── Admin Authentication Routes ───────────────────────────────────────────────
adminRouter.post('/login', (req, res) => {
  const ip = clientIp(req);

  // Check rate limit
  const rateLimitStatus = checkLoginRateLimit(ip);
  if (!rateLimitStatus.allowed) {
    return res.status(429).json({ error: rateLimitStatus.error });
  }

  const { password } = req.body || {};
  if (!password || typeof password !== 'string') {
    return res.status(400).json({ error: 'Password is required.' });
  }

  if (authenticateAdmin(password)) {
    recordLoginSuccess(ip);
    const token = createSessionToken();
    res.cookie('admin_session', token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: req.secure,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
    return res.json({ success: true });
  }

  recordLoginFailure(ip);
  return res.status(401).json({ error: 'Incorrect administrator password.' });
});

adminRouter.post('/logout', (req, res) => {
  res.clearCookie('admin_session', { httpOnly: true, sameSite: 'strict', secure: req.secure });
  res.json({ success: true });
});

adminRouter.get('/check-auth', requireAdminAuth, (req, res) => {
  res.json({ authenticated: true });
});

// ── Announcements Management ──────────────────────────────────────────────────
adminRouter.post(
  '/announcements',
  requireAdminAuth,
  announcementUpload.single('attachment'),
  (req, res) => {
    try {
      const { category, title, body, pinned, author } = req.body;
      if (!title || !body || !category) {
        return res.status(400).json({ error: 'Category, title, and body are required.' });
      }

      let attachment_url = null;
      let attachment_name = null;
      if (req.file) {
        attachment_url = `/uploads/${req.file.filename}`;
        attachment_name = req.file.originalname;
      }

      const post = dbQueries.createAnnouncement({
        category: category.trim(),
        title: title.trim(),
        body: body.trim(),
        attachment_url,
        attachment_name,
        pinned: pinned === 'true' || pinned === '1' || pinned === true,
        author: author ? author.trim() : 'Administration',
      });

      if (!isSilent(req)) {
        broadcastNotification({
          title: `📢 ${post.title}`,
          body: post.body.slice(0, 120),
          url: '/',
          tag: `announcement-${post.id}`,
        }).catch((e) => console.warn('[push error]', e.message));
      }

      res.status(201).json({ announcement: post });
    } catch (err) {
      serverError(res, 'Failed to create announcement.', err);
    }
  }
);

adminRouter.put(
  '/announcements/:id',
  requireAdminAuth,
  announcementUpload.single('attachment'),
  (req, res) => {
    try {
      const id = req.params.id;
      const current = dbQueries.getAnnouncementById(id);
      if (!current) {
        return res.status(404).json({ error: 'Announcement not found.' });
      }

      const { category, title, body, pinned, author, remove_attachment } = req.body;

      let attachment_url = current.attachment_url;
      let attachment_name = current.attachment_name;

      if (req.file) {
        if (current.attachment_url) safeUnlink(current.attachment_url);
        attachment_url = `/uploads/${req.file.filename}`;
        attachment_name = req.file.originalname;
      } else if (remove_attachment === 'true' || remove_attachment === '1') {
        if (current.attachment_url) safeUnlink(current.attachment_url);
        attachment_url = null;
        attachment_name = null;
      }

      let resolvedPinned = undefined;
      if (pinned !== undefined) {
        resolvedPinned = (pinned === 'true' || pinned === '1' || pinned === true || pinned === 1);
      } else if (title !== undefined || req.is('multipart/form-data')) {
        // In standard browser HTML FormData submissions, unchecked checkboxes are omitted.
        // Therefore, if the announcement form is being updated, an omitted pinned field means false.
        resolvedPinned = false;
      }

      const updated = dbQueries.updateAnnouncement(id, {
        category: category ? category.trim() : undefined,
        title: title ? title.trim() : undefined,
        body: body ? body.trim() : undefined,
        attachment_url,
        attachment_name,
        pinned: resolvedPinned,
        author: author ? author.trim() : undefined,
      });

      res.json({ announcement: updated });
    } catch (err) {
      serverError(res, 'Failed to update announcement.', err);
    }
  }
);

adminRouter.patch('/announcements/:id/pin', requireAdminAuth, (req, res) => {
  try {
    const id = req.params.id;
    const current = dbQueries.getAnnouncementById(id);
    if (!current) {
      return res.status(404).json({ error: 'Announcement not found.' });
    }

    const { pinned } = req.body;
    const newPinned = pinned !== undefined
      ? (pinned === true || pinned === 'true' || pinned === 1 || pinned === '1' ? 1 : 0)
      : (current.pinned ? 0 : 1);

    const updated = dbQueries.updateAnnouncement(id, { pinned: newPinned });
    res.json({
      announcement: updated,
      message: newPinned ? 'Announcement pinned to top.' : 'Announcement unpinned.'
    });
  } catch (err) {
    serverError(res, 'Failed to update pin status.', err);
  }
});

adminRouter.delete('/announcements/:id', requireAdminAuth, (req, res) => {
  try {
    const post = dbQueries.deleteAnnouncement(req.params.id);
    if (!post) {
      return res.status(404).json({ error: 'Announcement not found.' });
    }

    if (post.attachment_url) {
      safeUnlink(post.attachment_url);
    }

    res.json({ success: true, deleted: post });
  } catch (err) {
    serverError(res, 'Failed to delete announcement.', err);
  }
});

// ── Weekly Syllabus Management ────────────────────────────────────────────────
adminRouter.post(
  '/syllabus',
  requireAdminAuth,
  syllabusUpload.single('image'),
  (req, res) => {
    try {
      const { week_label } = req.body;
      if (!week_label || !week_label.trim()) {
        return res.status(400).json({ error: 'Week label / date is required (e.g. Week 4 - Oct 2026).' });
      }

      if (!req.file) {
        return res.status(400).json({ error: 'Syllabus image file is required.' });
      }

      const image_url = `/uploads/${req.file.filename}`;
      const post = dbQueries.createSyllabusPost({
        week_label: week_label.trim(),
        image_url,
      });

      if (!isSilent(req)) {
        broadcastNotification({
          title: '📅 Weekly Exam Syllabus Published',
          body: post.week_label,
          url: '/syllabus',
          tag: `syllabus-${post.id}`,
        }).catch((e) => console.warn('[push error]', e.message));
      }

      res.status(201).json({ syllabus: post });
    } catch (err) {
      serverError(res, 'Failed to upload syllabus.', err);
    }
  }
);

adminRouter.get('/syllabus', requireAdminAuth, (req, res) => {
  try {
    const list = dbQueries.getAllSyllabusPosts();
    res.json({ syllabusList: list });
  } catch (err) {
    serverError(res, 'Failed to fetch syllabus list.', err);
  }
});

adminRouter.patch('/syllabus/:id/archive', requireAdminAuth, (req, res) => {
  try {
    const id = req.params.id;
    const post = dbQueries.getSyllabusById(id);
    if (!post) {
      return res.status(404).json({ error: 'Syllabus post not found.' });
    }
    const targetArchived = req.body.is_archived !== undefined ? (req.body.is_archived ? 1 : 0) : (post.is_archived ? 0 : 1);
    const updated = dbQueries.setSyllabusArchived(id, targetArchived);
    res.json({ success: true, syllabus: updated });
  } catch (err) {
    serverError(res, 'Failed to update syllabus archive status.', err);
  }
});

adminRouter.delete('/syllabus/:id', requireAdminAuth, (req, res) => {
  try {
    const post = dbQueries.deleteSyllabusPost(req.params.id);
    if (!post) {
      return res.status(404).json({ error: 'Syllabus post not found.' });
    }

    if (post.image_url) {
      safeUnlink(post.image_url);
    }

    res.json({ success: true, deleted: post });
  } catch (err) {
    serverError(res, 'Failed to delete syllabus post.', err);
  }
});

// ── Phase Test Management (Major Exams Every 2-3 Months) ──────────────────────
adminRouter.get('/phase-tests', requireAdminAuth, (req, res) => {
  try {
    const list = dbQueries.getAllPhaseTests();
    res.json({ phaseTests: list });
  } catch (err) {
    serverError(res, 'Failed to fetch phase tests.', err);
  }
});

adminRouter.patch('/phase-tests/:id/archive', requireAdminAuth, (req, res) => {
  try {
    const id = req.params.id;
    const post = dbQueries.getPhaseTestById(id);
    if (!post) {
      return res.status(404).json({ error: 'Phase test not found.' });
    }
    const targetArchived = req.body.is_archived !== undefined ? (req.body.is_archived ? 1 : 0) : (post.is_archived ? 0 : 1);
    const updated = dbQueries.setPhaseTestArchived(id, targetArchived);
    res.json({ success: true, phaseTest: updated });
  } catch (err) {
    serverError(res, 'Failed to update phase test archive status.', err);
  }
});

adminRouter.post(
  '/phase-tests',
  requireAdminAuth,
  announcementUpload.single('attachment'),
  (req, res) => {
    try {
      const { title, phase_label, description, exam_date } = req.body;
      if (!title || !phase_label) {
        return res.status(400).json({ error: 'Title and Phase label are required.' });
      }

      let attachment_url = null;
      let attachment_name = null;
      if (req.file) {
        attachment_url = `/uploads/${req.file.filename}`;
        attachment_name = req.file.originalname;
      }

      const post = dbQueries.createPhaseTest({
        title: title.trim(),
        phase_label: phase_label.trim(),
        description: description ? description.trim() : '',
        attachment_url,
        attachment_name,
        exam_date: exam_date ? exam_date.trim() : null,
      });

      if (!isSilent(req)) {
        broadcastNotification({
          title: `🎯 Phase Test: ${post.title}`,
          body: `${post.phase_label}${post.exam_date ? ' • ' + post.exam_date : ''}`,
          url: '/phase-test',
          tag: `phase-${post.id}`,
        }).catch((e) => console.warn('[push error]', e.message));
      }

      res.status(201).json({ phaseTest: post });
    } catch (err) {
      serverError(res, 'Failed to create phase test post.', err);
    }
  }
);

adminRouter.delete('/phase-tests/:id', requireAdminAuth, (req, res) => {
  try {
    const post = dbQueries.deletePhaseTest(req.params.id);
    if (!post) {
      return res.status(404).json({ error: 'Phase test not found.' });
    }

    if (post.attachment_url) {
      safeUnlink(post.attachment_url);
    }

    res.json({ success: true, deleted: post });
  } catch (err) {
    serverError(res, 'Failed to delete phase test post.', err);
  }
});

// ── Answer Keys Management ────────────────────────────────────────────────────
adminRouter.get('/answer-keys', requireAdminAuth, (req, res) => {
  try {
    const list = dbQueries.getAllAnswerKeys();
    res.json({ answerKeys: list });
  } catch (err) {
    serverError(res, 'Failed to fetch answer keys.', err);
  }
});

adminRouter.post('/answer-keys', requireAdminAuth, answerKeyUpload, (req, res) => {
  try {
    const { title, test_date, subject, description } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Test title is required.' });
    }

    const files = req.files || {};
    const setAFile = files['set_a']?.[0];
    const setBFile = files['set_b']?.[0];
    const setCFile = files['set_c']?.[0];
    const setDFile = files['set_d']?.[0];

    if (!setAFile && !setBFile && !setCFile && !setDFile) {
      return res.status(400).json({ error: 'Please upload at least one answer key file (Set A or Set B).' });
    }

    const set_a_url = setAFile ? `/uploads/${setAFile.filename}` : null;
    const set_a_name = setAFile ? setAFile.originalname : null;

    const set_b_url = setBFile ? `/uploads/${setBFile.filename}` : null;
    const set_b_name = setBFile ? setBFile.originalname : null;

    const set_c_url = setCFile ? `/uploads/${setCFile.filename}` : null;
    const set_c_name = setCFile ? setCFile.originalname : null;

    const set_d_url = setDFile ? `/uploads/${setDFile.filename}` : null;
    const set_d_name = setDFile ? setDFile.originalname : null;

    const post = dbQueries.createAnswerKey({
      title: title.trim(),
      test_date: test_date ? test_date.trim() : null,
      subject: subject ? subject.trim() : null,
      description: description ? description.trim() : '',
      set_a_url,
      set_a_name,
      set_b_url,
      set_b_name,
      set_c_url,
      set_c_name,
      set_d_url,
      set_d_name,
    });

    if (!isSilent(req)) {
      broadcastNotification({
        title: `🔑 Answer Keys Released: ${post.title}`,
        body: `${post.subject ? post.subject + ' • ' : ''}${post.test_date ? post.test_date : 'Sets Available'}`,
        url: '/answer-keys',
        tag: `answer-keys-${post.id}`,
      }).catch((e) => console.warn('[push error]', e.message));
    }

    res.status(201).json({ answerKey: post });
  } catch (err) {
    serverError(res, 'Failed to create answer key post.', err);
  }
});

adminRouter.patch('/answer-keys/:id/archive', requireAdminAuth, (req, res) => {
  try {
    const id = req.params.id;
    const post = dbQueries.getAnswerKeyById(id);
    if (!post) {
      return res.status(404).json({ error: 'Answer key not found.' });
    }
    const targetArchived = req.body.is_archived !== undefined ? (req.body.is_archived ? 1 : 0) : (post.is_archived ? 0 : 1);
    const updated = dbQueries.setAnswerKeyArchived(id, targetArchived);
    res.json({ success: true, answerKey: updated });
  } catch (err) {
    serverError(res, 'Failed to update answer key archive status.', err);
  }
});

adminRouter.delete('/answer-keys/:id', requireAdminAuth, (req, res) => {
  try {
    const post = dbQueries.deleteAnswerKey(req.params.id);
    if (!post) {
      return res.status(404).json({ error: 'Answer key not found.' });
    }

    if (post.set_a_url) safeUnlink(post.set_a_url);
    if (post.set_b_url) safeUnlink(post.set_b_url);
    if (post.set_c_url) safeUnlink(post.set_c_url);
    if (post.set_d_url) safeUnlink(post.set_d_url);

    res.json({ success: true, deleted: post });
  } catch (err) {
    serverError(res, 'Failed to delete answer key.', err);
  }
});

// ── Categories Management ─────────────────────────────────────────────────────
adminRouter.post('/categories', requireAdminAuth, (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Category name is required.' });
    }
    const cat = dbQueries.createCategory(name);
    res.status(201).json({ category: cat });
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      return res.status(409).json({ error: 'Category with this name already exists.' });
    }
    serverError(res, 'Failed to create category.', err);
  }
});

adminRouter.delete('/categories/:id', requireAdminAuth, (req, res) => {
  try {
    const cat = dbQueries.deleteCategory(req.params.id);
    if (!cat) {
      return res.status(404).json({ error: 'Category not found.' });
    }
    res.json({ success: true, deleted: cat });
  } catch (err) {
    serverError(res, 'Failed to delete category.', err);
  }
});

// ── Contacts Management ───────────────────────────────────────────────────────
// Directory edits are silent: no push notification is ever sent from these routes.
const CONTACT_GROUPS = new Set(['general', 'transport']);

// Accepts "+91 98765 43210", "098765 43210", "9876543210"; stores the 10-digit mobile.
function normalizeIndianMobile(raw) {
  if (typeof raw !== 'string') return null;
  let digits = raw.replace(/[\s()-]/g, '');
  if (digits.startsWith('+91')) digits = digits.slice(3);
  else if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

function parseContact(body) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  const group = typeof body.group === 'string' ? body.group.trim().toLowerCase() : 'general';
  const phone = normalizeIndianMobile(body.phone);
  if (!name || name.length > 80) return { error: 'Name is required (up to 80 characters).' };
  if (!phone) return { error: 'Phone must be a 10-digit Indian mobile number, optionally with +91.' };
  if (!CONTACT_GROUPS.has(group)) return { error: 'Group must be general or transport.' };
  if (note.length > 80) return { error: 'Note must be 80 characters or fewer.' };
  return { contact: { name, phone, group, note: note || null } };
}

adminRouter.post('/contacts', requireAdminAuth, (req, res) => {
  try {
    const { contact, error } = parseContact(req.body || {});
    if (error) return res.status(400).json({ error });
    res.status(201).json({ contact: dbQueries.createContact(contact) });
  } catch (err) {
    serverError(res, 'Failed to create contact.', err);
  }
});

adminRouter.put('/contacts/:id', requireAdminAuth, (req, res) => {
  try {
    if (!dbQueries.getContactById(req.params.id)) return res.status(404).json({ error: 'Contact not found.' });
    const { contact, error } = parseContact(req.body || {});
    if (error) return res.status(400).json({ error });
    res.json({ contact: dbQueries.updateContact(req.params.id, contact) });
  } catch (err) {
    serverError(res, 'Failed to update contact.', err);
  }
});

adminRouter.delete('/contacts/:id', requireAdminAuth, (req, res) => {
  try {
    const deleted = dbQueries.deleteContact(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Contact not found.' });
    res.json({ success: true, deleted });
  } catch (err) {
    serverError(res, 'Failed to delete contact.', err);
  }
});

// ── Record sets ───────────────────────────────────────────────────────────────
// One row per set number. Posting a set number that exists updates it (new file replaces the old one).
// Never sends a push: sets arrive one at a time.
const MAX_RECORD_SET = 20;

function parseSections(raw) {
  if (raw === undefined) return undefined;
  return String(raw).split(',').map((x) => x.trim()).filter(Boolean).join(', ');
}

adminRouter.post('/record-sets', requireAdminAuth, announcementUpload.single('file'), (req, res) => {
  try {
    const n = Number(req.body.set_number);
    const sections = parseSections(req.body.sections);
    if (!Number.isInteger(n) || n < 1 || n > MAX_RECORD_SET) {
      if (req.file) safeUnlink(`/uploads/${req.file.filename}`);
      return res.status(400).json({ error: `Set number must be 1 to ${MAX_RECORD_SET}.` });
    }
    if (sections !== undefined && sections.length > 200) {
      if (req.file) safeUnlink(`/uploads/${req.file.filename}`);
      return res.status(400).json({ error: 'Sections must be 200 characters or fewer.' });
    }
    const file_url = req.file ? `/uploads/${req.file.filename}` : undefined;
    const file_name = req.file ? req.file.originalname : undefined;

    const existing = dbQueries.getRecordSetByNumber(n);
    if (!existing) {
      const set = dbQueries.createRecordSet({ set_number: n, sections: sections || '', file_url: file_url || null, file_name: file_name || null });
      return res.status(201).json({ set });
    }
    if (file_url && existing.file_url) safeUnlink(existing.file_url);
    const set = dbQueries.updateRecordSet(existing.id, {
      sections: sections === undefined ? existing.sections : sections,
      file_url: file_url || existing.file_url,
      file_name: file_name || existing.file_name,
    });
    res.json({ set });
  } catch (err) {
    serverError(res, 'Failed to save record set.', err);
  }
});

adminRouter.delete('/record-sets/:id', requireAdminAuth, (req, res) => {
  try {
    const set = dbQueries.deleteRecordSet(req.params.id);
    if (!set) return res.status(404).json({ error: 'Record set not found.' });
    if (set.file_url) safeUnlink(set.file_url);
    res.json({ success: true, deleted: set });
  } catch (err) {
    serverError(res, 'Failed to delete record set.', err);
  }
});
