/**
 * ============================================================================
 * CareBridge Family Health Hub - Google Apps Script REST API Backend (Code.gs)
 * ============================================================================
 * Strict Role-Based Access Control (RBAC), Salted SHA-256 PIN Hashing,
 * Login Lockout, Private Google Drive Health Vault, LockService Concurrency,
 * Stock Auto-Deduction, Neutral Target Comparisons & Daily Email Digest.
 *
 * NOTE: Personal organizer & reminder tracker ONLY. Does not provide medical
 * advice, diagnoses, or clinical normal/abnormal claims.
 */

const APP_CONSTANTS = {
  VAULT_FOLDER_NAME: 'CareBridge_Health_Vault',
  LOCKOUT_MAX_ATTEMPTS: 5,
  LOCKOUT_SECONDS: 900, // 15 minutes
  PARENT_SESSION_HOURS: 12,
  STAFF_SESSION_HOURS: 8,
  MAX_UPLOAD_BYTES: 4718592, // ~4.5 MB decoded
  ALLOWED_MIME_TYPES: [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp'
  ],
  ALLOWED_SHAPES: ['round', 'oval', 'capsule', 'strip', 'syrup', 'dropper'],
  SLOT_ORDER: ['Morning', 'Afternoon', 'Evening', 'Night'],
  SLOT_END_HOURS: {
    Morning: 11,
    Afternoon: 15,
    Evening: 19,
    Night: 22
  },
  DEFAULT_FAMILY_ID: 'FAM-DEMO',
  DEFAULT_JOIN_CODE: 'CB-DEMO',
  SESSION_PROP_PREFIX: 'CB_SESS_',
  FAIL_CACHE_PREFIX: 'CB_FAIL_',
  LOCK_CACHE_PREFIX: 'CB_LOCK_',
  BOOT_CACHE_PREFIX: 'CB_BOOT_',
  SYNC_VER_KEY: 'CB_SYNC_VER',
  BOOT_CACHE_TTL_SEC: 300 // 5 minutes server-side hot cache (matches fast ERP pattern)
};

const SHEET_SCHEMAS = {
  Families: [
    'FamilyID', 'FamilyName', 'JoinCode', 'CreatedBy', 'CreatedAt', 'Status',
    'SheetID', 'VaultFolderID', 'OwnerEmail'
  ],
  Parents: [
    'ParentID', 'FullName', 'RelationLabel', 'Age', 'Gender', 'BloodGroup',
    'Allergies', 'ConditionsNote', 'PrimaryDoctorName', 'PrimaryDoctorPhone',
    'HospitalName', 'EmergencyNote', 'BPTargetSysMax', 'BPTargetDiaMax',
    'FastingSugarMax', 'PostMealSugarMax', 'LastCheckInAt', 'Status', 'UpdatedAt', 'FamilyID'
  ],
  Medicines: [
    'MedicineID', 'ParentID', 'MedicineName', 'GenericComposition', 'DosageLabel',
    'PurposeTag', 'MealTiming', 'SlotsJSON', 'PillColorName', 'PillColorHex',
    'PillShape', 'ImageURL', 'StockQty', 'StockUnit', 'DosesPerDay',
    'RefillAlertDays', 'StartDate', 'EndDate', 'PrescribedBy', 'Instructions',
    'Status', 'UpdatedAt', 'FamilyID'
  ],
  DoseLogs: [
    'LogID', 'Date', 'ParentID', 'MedicineID', 'MedicineName', 'Slot',
    'Status', 'ActionTime', 'MarkedBy', 'Notes', 'FamilyID'
  ],
  Vitals: [
    'VitalID', 'Date', 'Timestamp', 'ParentID', 'SystolicBP', 'DiastolicBP',
    'PulseBPM', 'BloodSugar', 'SugarType', 'SpO2', 'TempF', 'WeightKg',
    'CustomFlag', 'Notes', 'LoggedBy', 'FamilyID'
  ],
  Reports: [
    'ReportID', 'Date', 'ParentID', 'Title', 'Category', 'LabOrDoctorName',
    'SummaryNotes', 'DriveFileID', 'MimeType', 'FileSizeKB', 'TagsJSON',
    'UploadedBy', 'CreatedAt', 'FamilyID'
  ],
  Appointments: [
    'ApptID', 'ParentID', 'Date', 'Time', 'DoctorName', 'Specialty',
    'ClinicHospital', 'Purpose', 'QuestionsChecklist', 'PostVisitNotes',
    'Status', 'CreatedBy', 'UpdatedAt', 'FamilyID'
  ],
  Settings: ['Key', 'Value'],
  Users: [
    'UserID', 'Username', 'FullName', 'PinHash', 'Role', 'LinkedParentIDs',
    'Status', 'LastLogin', 'Email', 'FamilyID'
  ],
  AuditLogs: ['Timestamp', 'Username', 'Role', 'Action', 'Details', 'FamilyID'],
  DailyRoutine: [
    'RoutineID', 'Date', 'ParentID', 'WaterGlasses', 'WalkMinutes',
    'MealsJSON', 'SleepQuality', 'Mood', 'UpdatedBy', 'UpdatedAt', 'FamilyID'
  ]
};

/* ============================================================================
 * HTTP ENTRY POINTS (CORS-SAFE TEXT/PLAIN JSON ROUTER)
 * ============================================================================ */

function doGet(e) {
  const start = Date.now();
  const params = (e && e.parameter) ? e.parameter : {};
  const action = String(params.action || 'health').trim();

  // Security: Only allow read-only health check over GET so tokens/PINs/mutations never appear in URLs
  if (action !== 'health') {
    return jsonResponse_({
      success: false,
      error: 'Method not allowed. Use HTTP POST with JSON body for API actions.',
      latencyMs: Date.now() - start
    });
  }

  const initialized = isDatabaseInitialized_();
  return jsonResponse_({
    success: true,
    service: 'CareBridge Family Health Hub API',
    initialized: initialized,
    timestamp: new Date().toISOString(),
    latencyMs: Date.now() - start
  });
}

function doPost(e) {
  const start = Date.now();
  // Reset per-request tenant routing memos
  _activeFamilyId = null;
  _sheetMemo = {};
  _tzMemo = null;
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ success: false, error: 'Missing request body', latencyMs: Date.now() - start });
    }
    const payload = JSON.parse(e.postData.contents);
    const action = String(payload.action || '').trim();
    if (!action) {
      return jsonResponse_({ success: false, error: 'Missing action field', latencyMs: Date.now() - start });
    }
    const result = routeAction_(action, payload) || {};
    result.latencyMs = Date.now() - start;
    return jsonResponse_(result);
  } catch (err) {
    return jsonResponse_({
      success: false,
      error: 'Server error: ' + (err && err.message ? err.message : String(err)),
      latencyMs: Date.now() - start
    });
  }
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function routeAction_(action, payload) {
  switch (action) {
    case 'health':
      return {
        success: true,
        service: 'CareBridge Family Health Hub API',
        initialized: isDatabaseInitialized_(),
        timestamp: new Date().toISOString()
      };
    case 'setup':
      return handleSetup_(payload);
    case 'login':
      return handleLogin_(payload);
    case 'signup':
      return handleSignup_(payload);
    case 'verify_signup_otp':
      return handleVerifySignupOtp_(payload);
    case 'request_pin_reset':
      return handleRequestPinReset_(payload);
    case 'confirm_pin_reset':
      return handleConfirmPinReset_(payload);
    case 'logout':
      return handleLogout_(payload);
    case 'get_bootstrap':
      return handleGetBootstrap_(payload);
    case 'get_users':
      return handleGetUsers_(payload);
    case 'save_user':
      return handleSaveUser_(payload);
    case 'save_parent':
      return handleSaveParent_(payload);
    case 'parent_checkin':
      return handleParentCheckIn_(payload);
    case 'save_medicine':
      return handleSaveMedicine_(payload);
    case 'delete_medicine':
      return handleDeleteMedicine_(payload);
    case 'restock_medicine':
      return handleRestockMedicine_(payload);
    case 'mark_dose':
      return handleMarkDose_(payload);
    case 'save_vital':
      return handleSaveVital_(payload);
    case 'delete_vital':
      return handleDeleteVital_(payload);
    case 'upload_report':
      return handleUploadReport_(payload);
    case 'get_report_file':
      return handleGetReportFile_(payload);
    case 'delete_report':
      return handleDeleteReport_(payload);
    case 'save_appointment':
      return handleSaveAppointment_(payload);
    case 'delete_appointment':
      return handleDeleteAppointment_(payload);
    case 'update_settings':
      return handleUpdateSettings_(payload);
    case 'export_backup_json':
      return handleExportBackupJson_(payload);
    case 'manage_digest_trigger':
      return handleManageDigestTrigger_(payload);
    case 'manage_morning_pulse_trigger':
      return handleManageMorningPulseTrigger_(payload);
    case 'manage_missed_dose_trigger':
      return handleManageMissedDoseTrigger_(payload);
    case 'run_missed_dose_check_now':
      return handleRunMissedDoseCheckNow_(payload);
    case 'get_public_health_feed':
      return handleGetPublicHealthFeed_(payload);
    case 'save_daily_routine':
      return handleSaveDailyRoutine_(payload);
    default:
      return { success: false, error: 'Unknown API action: ' + action };
  }
}

/* ============================================================================
 * SECURITY, HASHING, SESSION & RBAC MIDDLEWARE
 * ============================================================================ */

function generateRandomHex_(byteLen) {
  const raw = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  return raw.substring(0, Math.max(8, byteLen || 24));
}

function hashPin_(pin, salt) {
  const useSalt = salt || generateRandomHex_(16);
  const digestBytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    useSalt + String(pin),
    Utilities.Charset.UTF_8
  );
  const hashHex = digestBytes.map(function (b) {
    const v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');
  return useSalt + ':' + hashHex;
}

function verifyPin_(pin, storedSaltedHash) {
  const raw = String(storedSaltedHash || '');
  const parts = raw.split(':');
  if (parts.length !== 2) return false;
  const salt = parts[0];
  const expected = hashPin_(pin, salt);
  if (expected.length !== raw.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ raw.charCodeAt(i);
  }
  return diff === 0;
}

function getSessionTtlSeconds_(role) {
  const hours = role === 'PARENT'
    ? APP_CONSTANTS.PARENT_SESSION_HOURS
    : APP_CONSTANTS.STAFF_SESSION_HOURS;
  return hours * 3600;
}

function createSession_(user) {
  // Only prune expired sessions ~10% of the time to keep login ultra-fast
  if (Math.random() < 0.1) pruneExpiredSessions_();
  const token = 'cb_' + generateRandomHex_(32) + '_' + Date.now().toString(36);
  const ttlSec = getSessionTtlSeconds_(user.Role);
  const expiresAt = Date.now() + ttlSec * 1000;
  const sessionData = {
    userId: user.UserID,
    username: user.Username,
    fullName: user.FullName,
    role: user.Role,
    familyId: String(user.FamilyID || APP_CONSTANTS.DEFAULT_FAMILY_ID).trim() || APP_CONSTANTS.DEFAULT_FAMILY_ID,
    linkedParentIds: String(user.LinkedParentIDs || 'ALL').trim(),
    createdAt: Date.now(),
    expiresAt: expiresAt
  };
  const serialized = JSON.stringify(sessionData);

  // Cache for fast lookup (Apps Script CacheService max is 21600s = 6 hours)
  try {
    CacheService.getScriptCache().put(token, serialized, Math.min(ttlSec, 21600));
  } catch (e) { /* non-fatal */ }

  // Persist in ScriptProperties so 8h / 12h TTLs are faithfully honored
  PropertiesService.getScriptProperties().setProperty(
    APP_CONSTANTS.SESSION_PROP_PREFIX + token,
    serialized
  );

  return { token: token, expiresAt: new Date(expiresAt).toISOString(), user: sessionData };
}

function getSession_(token) {
  if (!token || typeof token !== 'string') return null;
  let raw = null;
  try {
    raw = CacheService.getScriptCache().get(token);
  } catch (e) { /* ignore */ }

  if (!raw) {
    raw = PropertiesService.getScriptProperties().getProperty(
      APP_CONSTANTS.SESSION_PROP_PREFIX + token
    );
  }
  if (!raw) return null;

  try {
    const sess = JSON.parse(raw);
    if (!sess.expiresAt || Date.now() > Number(sess.expiresAt)) {
      deleteSession_(token);
      return null;
    }
    return sess;
  } catch (e) {
    deleteSession_(token);
    return null;
  }
}

function deleteSession_(token) {
  if (!token) return;
  try {
    CacheService.getScriptCache().remove(token);
  } catch (e) { /* ignore */ }
  try {
    PropertiesService.getScriptProperties().deleteProperty(
      APP_CONSTANTS.SESSION_PROP_PREFIX + token
    );
  } catch (e) { /* ignore */ }
}

function revokeUserSessions_(userId) {
  try {
    const props = PropertiesService.getScriptProperties();
    const cache = CacheService.getScriptCache();
    const all = props.getProperties();
    Object.keys(all).forEach(function (k) {
      if (k.indexOf(APP_CONSTANTS.SESSION_PROP_PREFIX) !== 0) return;
      try {
        const s = JSON.parse(all[k]);
        if (String(s.userId) === String(userId)) {
          const token = k.slice(APP_CONSTANTS.SESSION_PROP_PREFIX.length);
          props.deleteProperty(k);
          cache.remove(token);
        }
      } catch (e) {
        props.deleteProperty(k);
      }
    });
  } catch (e) { /* non-fatal */ }
}

function sanitizeSheetText_(val) {
  const str = String(val === undefined || val === null ? '' : val).trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function sanitizeUrl_(val) {
  const str = String(val || '').trim();
  if (!str) return '';
  return /^https?:\/\//i.test(str) ? str : '';
}

function pruneExpiredSessions_() {
  try {
    const props = PropertiesService.getScriptProperties();
    const all = props.getProperties();
    const now = Date.now();
    Object.keys(all).forEach(function (k) {
      if (k.indexOf(APP_CONSTANTS.SESSION_PROP_PREFIX) !== 0) return;
      try {
        const s = JSON.parse(all[k]);
        if (!s.expiresAt || now > Number(s.expiresAt)) {
          props.deleteProperty(k);
        }
      } catch (e) {
        props.deleteProperty(k);
      }
    });
  } catch (e) { /* ignore cleanup failure */ }
}

function verifyAccess(token, allowedRoles) {
  const session = getSession_(token);
  if (!session) {
    return {
      authorized: false,
      expired: true,
      error: 'Unauthorized or session expired. Please sign in again.'
    };
  }
  if (allowedRoles && allowedRoles.length > 0 && allowedRoles.indexOf(session.role) === -1) {
    return {
      authorized: false,
      expired: false,
      error: 'Unauthorized or insufficient permissions'
    };
  }
  // Automatically route all subsequent sheet reads/writes to this user's dedicated family Google Sheet!
  if (session.familyId) {
    setActiveFamily_(session.familyId);
  }
  return { authorized: true, user: session };
}

function belongsToFamily_(row, user) {
  if (!row || !user) return false;
  const rowFam = String(row.FamilyID || APP_CONSTANTS.DEFAULT_FAMILY_ID).trim() || APP_CONSTANTS.DEFAULT_FAMILY_ID;
  const userFam = String(user.familyId || APP_CONSTANTS.DEFAULT_FAMILY_ID).trim() || APP_CONSTANTS.DEFAULT_FAMILY_ID;
  return rowFam === userFam;
}

function generateJoinCode_() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'CB-';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

function ensureColumnExists_(sheetName, colName) {
  const sh = getSheet_(sheetName);
  const lastCol = Math.max(1, sh.getLastColumn());
  const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  if (headers.indexOf(colName) === -1) {
    sh.getRange(1, lastCol + 1).setValue(colName).setFontWeight('bold').setBackground('#2B2926').setFontColor('#FFFFFF');
  }
}

function ensureFamiliesReady_() {
  const sh = getSheet_('Families');
  if (sh.getLastRow() < 2) {
    appendObjectRow_('Families', {
      FamilyID: APP_CONSTANTS.DEFAULT_FAMILY_ID,
      FamilyName: 'Mehta Family Care Hub',
      JoinCode: APP_CONSTANTS.DEFAULT_JOIN_CODE,
      CreatedBy: 'admin',
      CreatedAt: new Date().toISOString(),
      Status: 'ACTIVE'
    });
  }
  ['Users', 'Parents', 'Medicines', 'DoseLogs', 'DailyRoutine', 'Vitals', 'Reports', 'Appointments', 'AuditLogs'].forEach(function (name) {
    ensureColumnExists_(name, 'FamilyID');
  });
}

function getFamilyInfo_(familyId) {
  ensureFamiliesReady_();
  ['SheetID', 'VaultFolderID', 'OwnerEmail'].forEach(function (col) {
    ensureColumnExists_('Families', col);
  });
  const fid = String(familyId || APP_CONSTANTS.DEFAULT_FAMILY_ID).trim() || APP_CONSTANTS.DEFAULT_FAMILY_ID;
  const fams = readTable_('Families');
  return fams.find(function (f) { return String(f.FamilyID) === fid; }) || {
    FamilyID: fid,
    FamilyName: 'CareBridge Family Hub',
    JoinCode: fid === APP_CONSTANTS.DEFAULT_FAMILY_ID ? APP_CONSTANTS.DEFAULT_JOIN_CODE : '',
    Status: 'ACTIVE'
  };
}

const ROLE_DISPLAY_LABELS_ = {
  ADMIN: 'Admin',
  PARENT: 'Parent',
  CO_CAREGIVER: 'Co-Caregiver',
  ATTENDANT: 'Attendant'
};

function formatRoleLabel_(role) {
  const key = String(role || '').trim().toUpperCase();
  if (!key) return 'Member';
  if (ROLE_DISPLAY_LABELS_[key]) return ROLE_DISPLAY_LABELS_[key];
  return key.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, function (c) { return c.toUpperCase(); });
}

function resolveMemberRelationLabel_(fullName, role, existingLabel) {
  const r = String(role || '').trim().toUpperCase();
  const nameStr = String(fullName || '').trim();
  const rel = String(existingLabel || '').trim();

  // Fix legacy truncated "Home" label for Home Attendant / Nurse
  if (r === 'ATTENDANT' && (/^home$/i.test(rel) || (!rel && /^home\b/i.test(nameStr)))) {
    return 'Nurse';
  }
  if (rel && !/^home$/i.test(rel)) {
    return rel;
  }
  if (r === 'CO_CAREGIVER' && /^co[- ]?caregiver\b/i.test(nameStr)) {
    return 'Co-Caregiver';
  }
  if (r === 'ATTENDANT' && /^attendant\b/i.test(nameStr)) {
    return 'Attendant';
  }
  const firstWord = nameStr.replace(/[^A-Za-z0-9\s-]/g, ' ').trim().split(/\s+/).filter(Boolean)[0];
  return firstWord || formatRoleLabel_(r);
}

function userAlreadyMappedToParents_(userObj, familyParents) {
  const uName = String(userObj.FullName || '').trim().toLowerCase();
  const byName = familyParents.find(function (p) {
    return String(p.FullName || '').trim().toLowerCase() === uName;
  });
  if (byName) return byName;

  // If user is explicitly scoped to existing ParentID(s) (e.g. demo @parent -> PAR-01,PAR-02), do not duplicate
  const linked = String(userObj.LinkedParentIDs || '').trim();
  if (linked && linked.toUpperCase() !== 'ALL' && linked.toUpperCase() !== 'NONE') {
    const ids = linked.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    const matched = familyParents.filter(function (p) { return ids.indexOf(String(p.ParentID)) !== -1; });
    if (matched.length > 0) return matched[0];
  }
  return null;
}

function syncMemberProfileRow_(userObj, familyId, noteText) {
  const role = String(userObj.Role || '').trim().toUpperCase();
  // Only PARENT accounts are care recipients tracked in Parents / Top Bar / Daily Routine
  if (role !== 'PARENT') return null;
  if (String(userObj.Status || 'ACTIVE').toUpperCase() !== 'ACTIVE') return null;

  const existingParents = readTable_('Parents').filter(function (p) {
    return belongsToFamily_(p, { familyId: familyId });
  });
  const activeParents = existingParents.filter(function (p) {
    return String(p.Status || 'ACTIVE').toUpperCase() !== 'INACTIVE';
  });
  const match = userAlreadyMappedToParents_(userObj, activeParents);
  if (match) return match.ParentID;

  const cleanRel = resolveMemberRelationLabel_(userObj.FullName || userObj.Username, role, '');
  const newParentId = generateId_('PAR');
  appendObjectRow_('Parents', {
    ParentID: newParentId,
    FullName: userObj.FullName || userObj.Username,
    RelationLabel: cleanRel,
    Age: '',
    Gender: '',
    BloodGroup: '',
    Allergies: '',
    ConditionsNote: noteText || ('Auto-added member (' + formatRoleLabel_(role) + ')'),
    PrimaryDoctorName: '',
    PrimaryDoctorPhone: '',
    HospitalName: '',
    EmergencyNote: '',
    BPTargetSysMax: '',
    BPTargetDiaMax: '',
    FastingSugarMax: '',
    PostMealSugarMax: '',
    LastCheckInAt: '',
    Status: 'ACTIVE',
    UpdatedAt: new Date().toISOString(),
    FamilyID: familyId
  });
  return newParentId;
}

function canAccessParent(user, parentId) {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  const linked = String(user.linkedParentIds || '').trim();
  if (linked.toUpperCase() === 'ALL') return true;
  const list = linked.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  return list.indexOf(String(parentId || '').trim()) !== -1;
}

/* ============================================================================
 * SPREADSHEET & DRIVE HELPERS
 * ============================================================================ */

let _ssMemo = null;
let _tzMemo = null;
let _sheetMemo = {};
let _activeFamilyId = null;
let _famSSMemo = {};
const MASTER_ONLY_SHEETS = { Families: true, Users: true };

function getMasterSS_() {
  if (!_ssMemo) _ssMemo = SpreadsheetApp.getActiveSpreadsheet();
  return _ssMemo;
}

function setActiveFamily_(familyId) {
  const fid = String(familyId || APP_CONSTANTS.DEFAULT_FAMILY_ID).trim() || APP_CONSTANTS.DEFAULT_FAMILY_ID;
  if (_activeFamilyId !== fid) {
    _activeFamilyId = fid;
    _sheetMemo = {};
    _tzMemo = null;
  }
}

function getSS_() {
  const fid = _activeFamilyId || APP_CONSTANTS.DEFAULT_FAMILY_ID;
  if (fid === APP_CONSTANTS.DEFAULT_FAMILY_ID) return getMasterSS_();
  if (_famSSMemo[fid]) return _famSSMemo[fid];

  // Lookup dedicated SheetID from Master Families registry
  try {
    const sh = getMasterSS_().getSheetByName('Families');
    if (sh && sh.getLastRow() >= 2) {
      const vals = sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
      const headers = vals[0].map(function (h) { return String(h).trim(); });
      const idCol = headers.indexOf('FamilyID');
      const sheetCol = headers.indexOf('SheetID');
      if (idCol !== -1 && sheetCol !== -1) {
        for (let r = 1; r < vals.length; r++) {
          if (String(vals[r][idCol]) === fid && vals[r][sheetCol]) {
            const opened = SpreadsheetApp.openById(String(vals[r][sheetCol]).trim());
            _famSSMemo[fid] = opened;
            return opened;
          }
        }
      }
    }
  } catch (e) { /* fallback safely to Master SS */ }
  return getMasterSS_();
}

function getSheet_(name) {
  const useMaster = !!MASTER_ONLY_SHEETS[name];
  const cacheKey = (useMaster ? 'M_' : ('F_' + (_activeFamilyId || 'DEMO') + '_')) + name;
  if (_sheetMemo[cacheKey]) return _sheetMemo[cacheKey];
  const ss = useMaster ? getMasterSS_() : getSS_();
  let sh = ss.getSheetByName(name);
  if (!sh && SHEET_SCHEMAS[name]) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, SHEET_SCHEMAS[name].length).setValues([SHEET_SCHEMAS[name]]);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, SHEET_SCHEMAS[name].length)
      .setFontWeight('bold')
      .setBackground('#2B2926')
      .setFontColor('#FFFFFF');
  }
  _sheetMemo[cacheKey] = sh;
  return sh;
}

function provisionFamilySpreadsheet_(familyName, ownerEmail, joinCode) {
  const cleanName = 'CareBridge — ' + String(familyName || 'Family Care').trim();
  const newSS = SpreadsheetApp.create(cleanName);
  const newSheetId = newSS.getId();
  const sheetUrl = newSS.getUrl();

  // Create dedicated private Drive vault folder for this family's reports
  let vaultFolderId = '';
  try {
    const folder = DriveApp.createFolder('CareBridge_Vault_' + joinCode);
    folder.setDescription('Private CareBridge vault for ' + familyName);
    vaultFolderId = folder.getId();
  } catch (e) { /* non-fatal */ }

  // Initialize all 9 tenant sheets inside the family's own Google Sheet
  const tenantSheets = [
    'Parents', 'Medicines', 'DoseLogs', 'DailyRoutine',
    'Vitals', 'Reports', 'Appointments', 'Settings', 'AuditLogs'
  ];
  const defaultSheet = newSS.getSheets()[0];
  tenantSheets.forEach(function (name, idx) {
    const sh = idx === 0 ? defaultSheet.setName(name) : newSS.insertSheet(name);
    const headers = SHEET_SCHEMAS[name];
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length)
      .setFontWeight('bold')
      .setBackground('#2B2926')
      .setFontColor('#FFFFFF');
  });

  // Seed default Settings in the new family's sheet
  const settingsSh = newSS.getSheetByName('Settings');
  const defaults = [
    ['family_name', String(familyName || 'CareBridge Family Hub')],
    ['emergency_primary_name', 'Family Admin'],
    ['emergency_primary_phone', ''],
    ['local_pharmacy_name', 'Local Pharmacy'],
    ['local_pharmacy_whatsapp', ''],
    ['default_refill_alert_days', '5'],
    ['missed_dose_grace_mins', '90'],
    ['timezone', 'Asia/Kolkata'],
    ['caregiver_timezone', 'Asia/Kolkata'],
    ['drive_folder_id', vaultFolderId],
    ['enable_email_digest', 'false'],
    ['digest_email', String(ownerEmail || '')],
    ['enable_morning_pulse', 'false'],
    ['morning_pulse_hour', '10'],
    ['morning_pulse_email', String(ownerEmail || '')]
  ];
  settingsSh.getRange(2, 1, defaults.length, 2).setValues(defaults);

  // Share the new Google Sheet directly with the family admin's Gmail!
  let sharedOk = false;
  if (ownerEmail && ownerEmail.indexOf('@') !== -1) {
    try {
      DriveApp.getFileById(newSheetId).addEditor(String(ownerEmail).trim());
      sharedOk = true;
    } catch (e) { /* non-Google email or sharing restriction — owner can still view via JSON backup */ }
  }

  return {
    sheetId: newSheetId,
    sheetUrl: sheetUrl,
    vaultFolderId: vaultFolderId,
    sharedOk: sharedOk
  };
}

function isDatabaseInitialized_() {
  try {
    const sh = getMasterSS_().getSheetByName('Users');
    if (!sh) return false;
    return sh.getLastRow() >= 2;
  } catch (e) {
    return false;
  }
}

function readTable_(sheetName) {
  const sh = getSheet_(sheetName);
  const lastRow = sh.getLastRow();
  const lastCol = sh.getLastColumn();
  if (lastRow < 2 || lastCol < 1) return [];
  const values = sh.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = values[0].map(function (h) { return String(h).trim(); });
  const rows = [];
  for (let r = 1; r < values.length; r++) {
    const rowArr = values[r];
    if (rowArr.every(function (c) { return c === '' || c === null; })) continue;
    const obj = { _rowIndex: r + 1 };
    for (let c = 0; c < headers.length; c++) {
      let val = rowArr[c];
      if (val instanceof Date) {
        if (headers[c] === 'Date' || headers[c] === 'StartDate' || headers[c] === 'EndDate') {
          val = Utilities.formatDate(val, getTimezone_(), 'yyyy-MM-dd');
        } else if (headers[c] === 'Time') {
          val = Utilities.formatDate(val, getTimezone_(), 'HH:mm');
        } else {
          val = val.toISOString();
        }
      }
      obj[headers[c]] = val;
    }
    rows.push(obj);
  }
  return rows;
}

function getActualHeaders_(sheetName) {
  const sh = getSheet_(sheetName);
  const schema = SHEET_SCHEMAS[sheetName] || [];
  let lastCol = sh.getLastColumn();
  if (lastCol < 1 && schema.length > 0) {
    sh.getRange(1, 1, 1, schema.length).setValues([schema]);
    sh.setFrozenRows(1);
    return schema.slice();
  }
  let headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  // Ensure every column from SHEET_SCHEMAS exists at the end (never reorder existing columns!)
  schema.forEach(function (col) {
    if (headers.indexOf(col) === -1) {
      lastCol++;
      sh.getRange(1, lastCol).setValue(col).setFontWeight('bold').setBackground('#2B2926').setFontColor('#FFFFFF');
      headers.push(col);
    }
  });
  return headers;
}

function appendObjectRow_(sheetName, obj) {
  const sh = getSheet_(sheetName);
  const headers = getActualHeaders_(sheetName);
  const row = headers.map(function (h) {
    return (obj[h] !== undefined && obj[h] !== null) ? obj[h] : '';
  });
  sh.appendRow(row);
  return obj;
}

function updateObjectRow_(sheetName, rowIndex, obj) {
  const sh = getSheet_(sheetName);
  const headers = getActualHeaders_(sheetName);
  const row = headers.map(function (h) {
    return (obj[h] !== undefined && obj[h] !== null) ? obj[h] : '';
  });
  sh.getRange(rowIndex, 1, 1, headers.length).setValues([row]);
  return obj;
}

function deleteRowById_(sheetName, idCol, idVal) {
  const rows = readTable_(sheetName);
  const target = rows.find(function (r) { return String(r[idCol]) === String(idVal); });
  if (!target) return false;
  getSheet_(sheetName).deleteRow(target._rowIndex);
  return true;
}

function getSettingsMap_() {
  const rows = readTable_('Settings');
  const map = {};
  rows.forEach(function (r) {
    if (r.Key) map[String(r.Key)] = String(r.Value !== undefined ? r.Value : '');
  });
  return map;
}

function setSetting_(key, value) {
  const rows = readTable_('Settings');
  const existing = rows.find(function (r) { return String(r.Key) === String(key); });
  if (existing) {
    getSheet_('Settings').getRange(existing._rowIndex, 2).setValue(String(value));
  } else {
    getSheet_('Settings').appendRow([String(key), String(value)]);
  }
}

function getTimezone_() {
  if (_tzMemo) return _tzMemo;
  try {
    const sh = getSS_().getSheetByName('Settings');
    if (sh && sh.getLastRow() >= 2) {
      const vals = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
      for (let i = 0; i < vals.length; i++) {
        if (String(vals[i][0]) === 'timezone' && vals[i][1]) {
          _tzMemo = String(vals[i][1]);
          return _tzMemo;
        }
      }
    }
  } catch (e) { /* fallback */ }
  _tzMemo = 'Asia/Kolkata';
  return _tzMemo;
}

function formatDateYMD_(dateObj, tz) {
  return Utilities.formatDate(dateObj || new Date(), tz || getTimezone_(), 'yyyy-MM-dd');
}

function addDaysYMD_(daysOffset, tz) {
  const d = new Date();
  d.setDate(d.getDate() + daysOffset);
  return formatDateYMD_(d, tz);
}

function generateId_(prefix) {
  return prefix + '-' + Utilities.formatDate(new Date(), 'UTC', 'yyMMddHHmmss') +
    '-' + Math.floor(100 + Math.random() * 900);
}

function getSyncVersion_() {
  const cache = CacheService.getScriptCache();
  let ver = cache.get(APP_CONSTANTS.SYNC_VER_KEY);
  if (!ver) {
    ver = PropertiesService.getScriptProperties().getProperty(APP_CONSTANTS.SYNC_VER_KEY);
    if (!ver) {
      ver = 'v1_' + Date.now().toString(36);
      PropertiesService.getScriptProperties().setProperty(APP_CONSTANTS.SYNC_VER_KEY, ver);
    }
    try { cache.put(APP_CONSTANTS.SYNC_VER_KEY, ver, 21600); } catch (e) { /* ignore */ }
  }
  return ver;
}

function bumpSyncVersion_() {
  const ver = 'v_' + Date.now().toString(36) + '_' + Math.floor(Math.random() * 999);
  try { PropertiesService.getScriptProperties().setProperty(APP_CONSTANTS.SYNC_VER_KEY, ver); } catch (e) { /* ignore */ }
  try { CacheService.getScriptCache().put(APP_CONSTANTS.SYNC_VER_KEY, ver, 21600); } catch (e) { /* ignore */ }
  return ver;
}

function writeAudit_(user, action, details) {
  try {
    appendObjectRow_('AuditLogs', {
      Timestamp: new Date().toISOString(),
      Username: user ? user.username : 'system',
      Role: user ? user.role : 'SYSTEM',
      Action: String(action || ''),
      Details: String(details || '').substring(0, 500),
      FamilyID: (user && user.familyId) ? String(user.familyId) : APP_CONSTANTS.DEFAULT_FAMILY_ID
    });
  } catch (e) { /* never break primary flow */ }
  // Any mutating audit event bumps sync version so cached bootstraps invalidate instantly
  if (action && action !== 'LOGIN' && action !== 'LOGOUT' && action !== 'REPORT_VIEWED' && action !== 'REPORT_PREVIEW_DEMO' && action !== 'BACKUP_EXPORTED') {
    bumpSyncVersion_();
  }
}

function ensurePrivateVaultFolder_() {
  const settings = getSettingsMap_();
  const existingId = settings.drive_folder_id;
  if (existingId) {
    try {
      const folder = DriveApp.getFolderById(existingId);
      if (folder && !folder.isTrashed()) {
        return folder;
      }
    } catch (e) { /* recreate/find below */ }
  }

  const matches = DriveApp.getFoldersByName(APP_CONSTANTS.VAULT_FOLDER_NAME);
  let folder;
  if (matches.hasNext()) {
    folder = matches.next();
  } else {
    folder = DriveApp.createFolder(APP_CONSTANTS.VAULT_FOLDER_NAME);
    folder.setDescription('Private CareBridge Family Health Hub vault. Do not share publicly.');
  }
  setSetting_('drive_folder_id', folder.getId());
  return folder;
}

function safeParseJsonArray_(str) {
  if (Array.isArray(str)) return str;
  try {
    const parsed = JSON.parse(String(str || '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

/* ============================================================================
 * DATABASE SETUP & RICH DEMO SEED (action: "setup")
 * ============================================================================ */

function handleSetup_(payload) {
  const initialized = isDatabaseInitialized_();
  let actor = { username: 'setup', role: 'SYSTEM' };

  if (initialized) {
    const auth = verifyAccess(payload.token, ['ADMIN']);
    if (!auth.authorized) {
      return { success: false, error: 'Database already initialized. ADMIN sign-in required to re-run setup.' };
    }
    actor = auth.user;
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return { success: false, error: 'Setup is currently in progress. Please try again.' };
  }

  try {
    const ss = getSS_();
    Object.keys(SHEET_SCHEMAS).forEach(function (name) {
      let sh = ss.getSheetByName(name);
      if (!sh) {
        sh = ss.insertSheet(name);
      }
      if (sh.getLastRow() === 0) {
        sh.getRange(1, 1, 1, SHEET_SCHEMAS[name].length).setValues([SHEET_SCHEMAS[name]]);
        sh.setFrozenRows(1);
        sh.getRange(1, 1, 1, SHEET_SCHEMAS[name].length)
          .setFontWeight('bold')
          .setBackground('#2B2926')
          .setFontColor('#FFFFFF');
      }
    });

    // Ensure private Google Drive folder (owner-only)
    const vaultFolder = ensurePrivateVaultFolder_();
    const tz = 'Asia/Kolkata';
    const todayStr = formatDateYMD_(new Date(), tz);
    const nowIso = new Date().toISOString();

    const seeded = {};

    // Seed Settings
    if (readTable_('Settings').length === 0) {
      const defaults = [
        ['family_name', 'Mehta Family Care Hub'],
        ['emergency_primary_name', 'Aarav Mehta (Primary Caregiver)'],
        ['emergency_primary_phone', '+919876543210'],
        ['local_pharmacy_name', 'Apollo Neighbourhood Pharmacy'],
        ['local_pharmacy_whatsapp', '919876543210'],
        ['default_refill_alert_days', '5'],
        ['missed_dose_grace_mins', '90'],
        ['timezone', tz],
        ['drive_folder_id', vaultFolder.getId()],
        ['enable_email_digest', 'false'],
        ['digest_email', ''],
        ['enable_morning_pulse', 'false'],
        ['morning_pulse_hour', '10'],
        ['morning_pulse_email', ''],
        ['caregiver_timezone', 'Asia/Kolkata']
      ];
      getSheet_('Settings').getRange(2, 1, defaults.length, 2).setValues(defaults);
      seeded.Settings = defaults.length;
    } else {
      setSetting_('drive_folder_id', vaultFolder.getId());
    }

    // Seed Users (Salted SHA-256 PINs)
    if (readTable_('Users').length === 0) {
      const demoUsers = [
        {
          UserID: 'USR-01', Username: 'admin', FullName: 'Primary Caregiver (Owner)',
          PinHash: hashPin_('1234'), Role: 'ADMIN', LinkedParentIDs: 'ALL',
          Status: 'ACTIVE', LastLogin: ''
        },
        {
          UserID: 'USR-02', Username: 'parent', FullName: 'Rajesh & Sunita Mehta',
          PinHash: hashPin_('4444'), Role: 'PARENT', LinkedParentIDs: 'PAR-01,PAR-02',
          Status: 'ACTIVE', LastLogin: ''
        },
        {
          UserID: 'USR-03', Username: 'sibling', FullName: 'Co-Caregiver (Family)',
          PinHash: hashPin_('2222'), Role: 'CO_CAREGIVER', LinkedParentIDs: 'ALL',
          Status: 'ACTIVE', LastLogin: ''
        },
        {
          UserID: 'USR-04', Username: 'nurse', FullName: 'Home Attendant',
          PinHash: hashPin_('3333'), Role: 'ATTENDANT', LinkedParentIDs: 'PAR-01,PAR-02',
          Status: 'ACTIVE', LastLogin: ''
        }
      ];
      demoUsers.forEach(function (u) { appendObjectRow_('Users', u); });
      seeded.Users = demoUsers.length;
    }

    // Seed Parents
    if (readTable_('Parents').length === 0) {
      const demoParents = [
        {
          ParentID: 'PAR-01', FullName: 'Rajesh Mehta', RelationLabel: 'Dad',
          Age: 68, Gender: 'Male', BloodGroup: 'O+',
          Allergies: 'Sulfa medications (sample note)',
          ConditionsNote: 'BP & glycemic tracking routine (demo profile)',
          PrimaryDoctorName: 'Dr. Vikram Deshmukh',
          PrimaryDoctorPhone: '+919820011223',
          HospitalName: 'Sahyadri Multispeciality Hospital',
          EmergencyNote: 'Carry latest BP log & spectacles. Gate passcode with neighbor (demo).',
          BPTargetSysMax: 135, BPTargetDiaMax: 85,
          FastingSugarMax: 120, PostMealSugarMax: 160,
          LastCheckInAt: nowIso, Status: 'ACTIVE', UpdatedAt: nowIso
        },
        {
          ParentID: 'PAR-02', FullName: 'Sunita Mehta', RelationLabel: 'Mom',
          Age: 64, Gender: 'Female', BloodGroup: 'B+',
          Allergies: 'None documented (sample note)',
          ConditionsNote: 'Thyroid, bone health & eye comfort routine (demo profile)',
          PrimaryDoctorName: 'Dr. Meera Kulkarni',
          PrimaryDoctorPhone: '+919820044556',
          HospitalName: 'Deenanath Care Clinic',
          EmergencyNote: 'Keep emergency contact card in handbag (demo).',
          BPTargetSysMax: 130, BPTargetDiaMax: 85,
          FastingSugarMax: 115, PostMealSugarMax: 155,
          LastCheckInAt: nowIso, Status: 'ACTIVE', UpdatedAt: nowIso
        }
      ];
      demoParents.forEach(function (p) { appendObjectRow_('Parents', p); });
      seeded.Parents = demoParents.length;
    }

    // Seed Medicines (8 realistic visual demo records; 2 low stock, 1 out of stock)
    if (readTable_('Medicines').length === 0) {
      const demoMeds = [
        {
          MedicineID: 'MED-01', ParentID: 'PAR-01',
          MedicineName: 'Morning BP Tablet (Demo)',
          GenericComposition: 'Sample Vascular Support 40 mg',
          DosageLabel: '1 tablet', PurposeTag: 'Blood Pressure',
          MealTiming: 'After Food', SlotsJSON: JSON.stringify(['Morning']),
          PillColorName: 'Soft White', PillColorHex: '#F3F4F6', PillShape: 'round',
          ImageURL: '', StockQty: 22, StockUnit: 'Tablets', DosesPerDay: 1,
          RefillAlertDays: 5, StartDate: addDaysYMD_(-90, tz), EndDate: '',
          PrescribedBy: 'Dr. Vikram Deshmukh',
          Instructions: 'Demo entry: take with a full glass of water after breakfast.',
          Status: 'ACTIVE', UpdatedAt: nowIso
        },
        {
          MedicineID: 'MED-02', ParentID: 'PAR-01',
          MedicineName: 'Glycemic Support Tablet (Demo)',
          GenericComposition: 'Sample Glucose Balance 500 mg',
          DosageLabel: '1 tablet', PurposeTag: 'Blood Sugar',
          MealTiming: 'With Food', SlotsJSON: JSON.stringify(['Morning', 'Night']),
          PillColorName: 'Sky Blue', PillColorHex: '#60A5FA', PillShape: 'oval',
          ImageURL: '', StockQty: 6, StockUnit: 'Tablets', DosesPerDay: 2, // 3 days left -> REFILL_SOON
          RefillAlertDays: 5, StartDate: addDaysYMD_(-120, tz), EndDate: '',
          PrescribedBy: 'Dr. Vikram Deshmukh',
          Instructions: 'Demo entry: log with breakfast and dinner.',
          Status: 'ACTIVE', UpdatedAt: nowIso
        },
        {
          MedicineID: 'MED-03', ParentID: 'PAR-01',
          MedicineName: 'Cholesterol Evening Tablet (Demo)',
          GenericComposition: 'Sample Lipid Care 10 mg',
          DosageLabel: '1 tablet', PurposeTag: 'Lipid Routine',
          MealTiming: 'After Food', SlotsJSON: JSON.stringify(['Night']),
          PillColorName: 'Warm Peach', PillColorHex: '#FDBA74', PillShape: 'round',
          ImageURL: '', StockQty: 18, StockUnit: 'Tablets', DosesPerDay: 1,
          RefillAlertDays: 5, StartDate: addDaysYMD_(-60, tz), EndDate: '',
          PrescribedBy: 'Dr. Vikram Deshmukh',
          Instructions: 'Demo entry: evening routine after dinner.',
          Status: 'ACTIVE', UpdatedAt: nowIso
        },
        {
          MedicineID: 'MED-04', ParentID: 'PAR-01',
          MedicineName: 'Vitamin D3 Capsule (Demo)',
          GenericComposition: 'Cholecalciferol Softgel (Demo)',
          DosageLabel: '1 capsule', PurposeTag: 'Supplement',
          MealTiming: 'After Food', SlotsJSON: JSON.stringify(['Afternoon']),
          PillColorName: 'Amber Gold', PillColorHex: '#F59E0B', PillShape: 'capsule',
          ImageURL: '', StockQty: 0, StockUnit: 'Capsules', DosesPerDay: 1, // OUT_OF_STOCK
          RefillAlertDays: 5, StartDate: addDaysYMD_(-45, tz), EndDate: '',
          PrescribedBy: 'Dr. Vikram Deshmukh',
          Instructions: 'Demo entry: currently out of stock to showcase refill alert.',
          Status: 'ACTIVE', UpdatedAt: nowIso
        },
        {
          MedicineID: 'MED-05', ParentID: 'PAR-02',
          MedicineName: 'Thyroid Morning Tablet (Demo)',
          GenericComposition: 'Sample Thyroid Support 50 mcg',
          DosageLabel: '1 tablet', PurposeTag: 'Thyroid',
          MealTiming: 'Before Food', SlotsJSON: JSON.stringify(['Morning']),
          PillColorName: 'Blush Pink', PillColorHex: '#F9A8D4', PillShape: 'round',
          ImageURL: '', StockQty: 26, StockUnit: 'Tablets', DosesPerDay: 1,
          RefillAlertDays: 5, StartDate: addDaysYMD_(-180, tz), EndDate: '',
          PrescribedBy: 'Dr. Meera Kulkarni',
          Instructions: 'Demo entry: take on empty stomach 30 mins before tea.',
          Status: 'ACTIVE', UpdatedAt: nowIso
        },
        {
          MedicineID: 'MED-06', ParentID: 'PAR-02',
          MedicineName: 'Calcium Tablet (Demo)',
          GenericComposition: 'Sample Bone Health Combo',
          DosageLabel: '1 tablet', PurposeTag: 'Bone Health',
          MealTiming: 'After Food', SlotsJSON: JSON.stringify(['Afternoon']),
          PillColorName: 'Ivory Cream', PillColorHex: '#EFE6D5', PillShape: 'oval',
          ImageURL: '', StockQty: 3, StockUnit: 'Tablets', DosesPerDay: 1, // 3 days left -> REFILL_SOON
          RefillAlertDays: 5, StartDate: addDaysYMD_(-90, tz), EndDate: '',
          PrescribedBy: 'Dr. Meera Kulkarni',
          Instructions: 'Demo entry: keep separate from morning thyroid tablet.',
          Status: 'ACTIVE', UpdatedAt: nowIso
        },
        {
          MedicineID: 'MED-07', ParentID: 'PAR-02',
          MedicineName: 'Joint Comfort Tablet (Demo)',
          GenericComposition: 'Sample Mobility Support',
          DosageLabel: '1 strip unit', PurposeTag: 'Joint Comfort',
          MealTiming: 'With Food', SlotsJSON: JSON.stringify(['Evening']),
          PillColorName: 'Sage Mint', PillColorHex: '#6EE7B7', PillShape: 'strip',
          ImageURL: '', StockQty: 14, StockUnit: 'Tablets', DosesPerDay: 1,
          RefillAlertDays: 5, StartDate: addDaysYMD_(-30, tz), EndDate: '',
          PrescribedBy: 'Dr. Meera Kulkarni',
          Instructions: 'Demo entry: evening comfort reminder with snack.',
          Status: 'ACTIVE', UpdatedAt: nowIso
        },
        {
          MedicineID: 'MED-08', ParentID: 'PAR-02',
          MedicineName: 'Eye Lubricant Drops (Demo)',
          GenericComposition: 'Sample Tear Comfort Solution',
          DosageLabel: '1–2 drops', PurposeTag: 'Eye Care',
          MealTiming: 'After Food', SlotsJSON: JSON.stringify(['Morning', 'Night']),
          PillColorName: 'Clinical Teal', PillColorHex: '#0F766E', PillShape: 'dropper',
          ImageURL: '', StockQty: 24, StockUnit: 'Drops', DosesPerDay: 2,
          RefillAlertDays: 5, StartDate: addDaysYMD_(-20, tz), EndDate: '',
          PrescribedBy: 'Dr. Meera Kulkarni',
          Instructions: 'Demo entry: keep bottle cap tightly closed after use.',
          Status: 'ACTIVE', UpdatedAt: nowIso
        }
      ];
      demoMeds.forEach(function (m) { appendObjectRow_('Medicines', m); });
      seeded.Medicines = demoMeds.length;
    }

    // Seed today's sample DoseLogs
    if (readTable_('DoseLogs').length === 0) {
      const sampleLogs = [
        {
          LogID: 'LOG-DEMO-1', Date: todayStr, ParentID: 'PAR-01',
          MedicineID: 'MED-01', MedicineName: 'Morning BP Tablet (Demo)',
          Slot: 'Morning', Status: 'TAKEN', ActionTime: '08:15 AM',
          MarkedBy: 'parent', Notes: 'Logged after breakfast'
        },
        {
          LogID: 'LOG-DEMO-2', Date: todayStr, ParentID: 'PAR-02',
          MedicineID: 'MED-05', MedicineName: 'Thyroid Morning Tablet (Demo)',
          Slot: 'Morning', Status: 'TAKEN', ActionTime: '06:50 AM',
          MarkedBy: 'parent', Notes: 'Taken before morning tea'
        },
        {
          LogID: 'LOG-DEMO-3', Date: todayStr, ParentID: 'PAR-02',
          MedicineID: 'MED-08', MedicineName: 'Eye Lubricant Drops (Demo)',
          Slot: 'Morning', Status: 'TAKEN', ActionTime: '09:05 AM',
          MarkedBy: 'nurse', Notes: ''
        }
      ];
      sampleLogs.forEach(function (l) { appendObjectRow_('DoseLogs', l); });
      seeded.DoseLogs = sampleLogs.length;
    }

    // Seed 14 days of realistic Vitals for both parents
    if (readTable_('Vitals').length === 0) {
      let count = 0;
      const dadSys = [128, 130, 132, 126, 138, 131, 129, 134, 127, 130, 141, 132, 129, 131];
      const dadDia = [80, 82, 83, 79, 86, 82, 80, 84, 78, 81, 88, 82, 80, 82];
      const dadSugar = [110, 114, 148, 112, 118, 152, 108, 116, 168, 112, 115, 146, 109, 113];
      const momSys = [122, 124, 126, 120, 125, 128, 123, 121, 134, 124, 122, 126, 123, 121];
      const momDia = [78, 79, 80, 76, 80, 82, 78, 77, 86, 79, 78, 80, 78, 77];
      const momSugar = [104, 108, 138, 102, 106, 142, 101, 109, 159, 105, 103, 140, 106, 104];

      for (let i = 13; i >= 0; i--) {
        const idx = 13 - i;
        const dStr = addDaysYMD_(-i, tz);
        const dadType = idx % 3 === 2 ? 'Post-Meal' : 'Fasting';
        const momType = idx % 3 === 2 ? 'Post-Meal' : 'Fasting';

        const dadFlag = evaluateCustomFlag_(
          { BPTargetSysMax: 135, BPTargetDiaMax: 85, FastingSugarMax: 120, PostMealSugarMax: 160 },
          dadSys[idx], dadDia[idx], dadSugar[idx], dadType
        );
        appendObjectRow_('Vitals', {
          VitalID: 'VIT-D-' + (idx + 1), Date: dStr,
          Timestamp: dStr + 'T08:30:00.000Z', ParentID: 'PAR-01',
          SystolicBP: dadSys[idx], DiastolicBP: dadDia[idx],
          PulseBPM: 70 + (idx % 6), BloodSugar: dadSugar[idx],
          SugarType: dadType, SpO2: 98 - (idx % 2), TempF: 98.2,
          WeightKg: (72.4 - (idx * 0.04)).toFixed(1),
          CustomFlag: dadFlag, Notes: idx === 10 ? 'Logged after brisk morning walk (demo)' : '',
          LoggedBy: idx % 2 === 0 ? 'nurse' : 'parent'
        });
        count++;

        const momFlag = evaluateCustomFlag_(
          { BPTargetSysMax: 130, BPTargetDiaMax: 85, FastingSugarMax: 115, PostMealSugarMax: 155 },
          momSys[idx], momDia[idx], momSugar[idx], momType
        );
        appendObjectRow_('Vitals', {
          VitalID: 'VIT-M-' + (idx + 1), Date: dStr,
          Timestamp: dStr + 'T08:45:00.000Z', ParentID: 'PAR-02',
          SystolicBP: momSys[idx], DiastolicBP: momDia[idx],
          PulseBPM: 74 + (idx % 5), BloodSugar: momSugar[idx],
          SugarType: momType, SpO2: 98, TempF: 98.4,
          WeightKg: (61.2 - (idx * 0.02)).toFixed(1),
          CustomFlag: momFlag, Notes: '',
          LoggedBy: idx % 2 === 0 ? 'parent' : 'nurse'
        });
        count++;
      }
      seeded.Vitals = count;
    }

    // Seed 5 sample Reports (DriveFileID: DEMO_SAMPLE)
    if (readTable_('Reports').length === 0) {
      const demoReports = [
        {
          ReportID: 'REP-01', Date: addDaysYMD_(-5, tz), ParentID: 'PAR-01',
          Title: 'Quarterly Blood Panel & HbA1c (Sample)',
          Category: 'Blood Test', LabOrDoctorName: 'ThyroCare Diagnostics',
          SummaryNotes: 'Placeholder demo record. Upload real PDF/JPG to replace.',
          DriveFileID: 'DEMO_SAMPLE', MimeType: 'application/pdf', FileSizeKB: 340,
          TagsJSON: JSON.stringify(['Quarterly', 'Glucose', 'Demo']),
          UploadedBy: 'admin', CreatedAt: nowIso
        },
        {
          ReportID: 'REP-02', Date: addDaysYMD_(-18, tz), ParentID: 'PAR-01',
          Title: 'Cardiology Consultation Prescription (Sample)',
          Category: 'Prescription', LabOrDoctorName: 'Dr. Vikram Deshmukh',
          SummaryNotes: 'Routine follow-up prescription metadata for demo.',
          DriveFileID: 'DEMO_SAMPLE', MimeType: 'image/jpeg', FileSizeKB: 480,
          TagsJSON: JSON.stringify(['Prescription', 'Demo']),
          UploadedBy: 'admin', CreatedAt: nowIso
        },
        {
          ReportID: 'REP-03', Date: addDaysYMD_(-42, tz), ParentID: 'PAR-01',
          Title: 'Annual ECG Strip Copy (Sample)',
          Category: 'ECG / Heart', LabOrDoctorName: 'Sahyadri Multispeciality Hospital',
          SummaryNotes: 'Saved copy of annual check-up ECG record.',
          DriveFileID: 'DEMO_SAMPLE', MimeType: 'application/pdf', FileSizeKB: 620,
          TagsJSON: JSON.stringify(['Annual', 'Heart', 'Demo']),
          UploadedBy: 'sibling', CreatedAt: nowIso
        },
        {
          ReportID: 'REP-04', Date: addDaysYMD_(-12, tz), ParentID: 'PAR-02',
          Title: 'Thyroid & Vitamin Profile (Sample)',
          Category: 'Blood Test', LabOrDoctorName: 'Deenanath Lab',
          SummaryNotes: 'Placeholder report record for Sunita Mehta.',
          DriveFileID: 'DEMO_SAMPLE', MimeType: 'application/pdf', FileSizeKB: 290,
          TagsJSON: JSON.stringify(['Thyroid', 'Vitamins', 'Demo']),
          UploadedBy: 'admin', CreatedAt: nowIso
        },
        {
          ReportID: 'REP-05', Date: addDaysYMD_(-65, tz), ParentID: 'PAR-02',
          Title: 'Knee X-Ray Imaging Copy (Sample)',
          Category: 'Scan / X-Ray', LabOrDoctorName: 'Deenanath Care Clinic',
          SummaryNotes: 'Orthopedic visit reference scan placeholder.',
          DriveFileID: 'DEMO_SAMPLE', MimeType: 'image/png', FileSizeKB: 810,
          TagsJSON: JSON.stringify(['Scan', 'Joint', 'Demo']),
          UploadedBy: 'admin', CreatedAt: nowIso
        }
      ];
      demoReports.forEach(function (r) { appendObjectRow_('Reports', r); });
      seeded.Reports = demoReports.length;
    }

    // Seed 3 sample Appointments
    if (readTable_('Appointments').length === 0) {
      const demoAppts = [
        {
          ApptID: 'APT-01', ParentID: 'PAR-01', Date: addDaysYMD_(4, tz), Time: '10:30',
          DoctorName: 'Dr. Vikram Deshmukh', Specialty: 'Cardiology / General',
          ClinicHospital: 'Sahyadri Multispeciality Hospital',
          Purpose: 'Routine BP & Quarterly Log Review',
          QuestionsChecklist: 'Share 30-day BP summary printout\nConfirm refill duration for morning tablets\nAsk about travel checklist',
          PostVisitNotes: '', Status: 'UPCOMING', CreatedBy: 'admin', UpdatedAt: nowIso
        },
        {
          ApptID: 'APT-02', ParentID: 'PAR-02', Date: addDaysYMD_(9, tz), Time: '17:00',
          DoctorName: 'Dr. Meera Kulkarni', Specialty: 'Internal Medicine',
          ClinicHospital: 'Deenanath Care Clinic',
          Purpose: 'Thyroid Report Review & Eye Drop Refill',
          QuestionsChecklist: 'Review latest blood panel PDF\nAsk about calcium timing with meals',
          PostVisitNotes: '', Status: 'UPCOMING', CreatedBy: 'admin', UpdatedAt: nowIso
        },
        {
          ApptID: 'APT-03', ParentID: 'PAR-01', Date: addDaysYMD_(-24, tz), Time: '11:00',
          DoctorName: 'Dr. Vikram Deshmukh', Specialty: 'Cardiology / General',
          ClinicHospital: 'Sahyadri Multispeciality Hospital',
          Purpose: 'Routine Follow-Up Visit',
          QuestionsChecklist: 'Check vitamin D capsule stock',
          PostVisitNotes: 'Demo note: Doctor reviewed logged BP and sugar sheet; requested next review in 4 weeks.',
          Status: 'COMPLETED', CreatedBy: 'sibling', UpdatedAt: nowIso
        }
      ];
      demoAppts.forEach(function (a) { appendObjectRow_('Appointments', a); });
      seeded.Appointments = demoAppts.length;
    }

    writeAudit_(actor, 'SETUP_DB', 'Database verified/seeded. Drive vault ID: ' + vaultFolder.getId());

    return {
      success: true,
      message: 'CareBridge database and private Drive vault are ready.',
      driveFolderName: APP_CONSTANTS.VAULT_FOLDER_NAME,
      seeded: seeded
    };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * AUTHENTICATION & USER RBAC ENDPOINTS
 * ============================================================================ */

function handleLogin_(payload) {
  if (!isDatabaseInitialized_()) {
    return {
      success: false,
      needsSetup: true,
      error: 'Database is not initialized yet. Run "Setup Demo DB" first.'
    };
  }

  const username = String(payload.username || '').trim().toLowerCase();
  const pin = String(payload.pin || '').trim();
  if (!username || !pin) {
    return { success: false, error: 'Username and PIN are required.' };
  }

  const cache = CacheService.getScriptCache();
  const lockKey = APP_CONSTANTS.LOCK_CACHE_PREFIX + username;
  const failKey = APP_CONSTANTS.FAIL_CACHE_PREFIX + username;

  const lockUntil = cache.get(lockKey);
  if (lockUntil && Number(lockUntil) > Date.now()) {
    const minsLeft = Math.ceil((Number(lockUntil) - Date.now()) / 60000);
    return {
      success: false,
      locked: true,
      error: 'Account temporarily locked after repeated failed attempts. Try again in ' + minsLeft + ' min.'
    };
  }

  const users = readTable_('Users');
  const user = users.find(function (u) {
    return String(u.Username || '').trim().toLowerCase() === username ||
      (u.Email && String(u.Email).trim().toLowerCase() === username);
  });

  if (!user || !verifyPin_(pin, user.PinHash)) {
    const fails = (parseInt(cache.get(failKey) || '0', 10) || 0) + 1;
    cache.put(failKey, String(fails), APP_CONSTANTS.LOCKOUT_SECONDS);
    if (fails >= APP_CONSTANTS.LOCKOUT_MAX_ATTEMPTS) {
      cache.put(lockKey, String(Date.now() + APP_CONSTANTS.LOCKOUT_SECONDS * 1000), APP_CONSTANTS.LOCKOUT_SECONDS);
      writeAudit_({ username: username, role: 'UNKNOWN' }, 'LOGIN_LOCKED', 'Locked for 15 minutes after 5 failed attempts');
      return {
        success: false,
        locked: true,
        error: 'Too many failed attempts. Account locked for 15 minutes.'
      };
    }
    const left = APP_CONSTANTS.LOCKOUT_MAX_ATTEMPTS - fails;
    return {
      success: false,
      error: 'Invalid username or PIN. (' + left + ' attempt' + (left === 1 ? '' : 's') + ' remaining before temporary lock)'
    };
  }

  if (String(user.Status).toUpperCase() === 'PENDING') {
    return {
      success: false,
      error: 'This account is still PENDING from an earlier signup. Open Users & RBAC as admin and click Approve (or change Status to ACTIVE in the Users sheet).'
    };
  }
  if (String(user.Status).toUpperCase() !== 'ACTIVE') {
    return {
      success: false,
      error: 'This account is inactive. Please contact the Family Admin.'
    };
  }

  // Clear brute-force counters
  cache.remove(failKey);
  cache.remove(lockKey);

  // Update LastLogin
  user.LastLogin = new Date().toISOString();
  updateObjectRow_('Users', user._rowIndex, user);

  const session = createSession_(user);
  writeAudit_(session.user, 'LOGIN', 'Signed in successfully');

  // Return bootstrap snapshot directly inside login response (saves an entire round-trip!)
  let bootstrap = null;
  try {
    const bootRes = handleGetBootstrap_({ token: session.token });
    if (bootRes && bootRes.success) bootstrap = bootRes;
  } catch (e) { /* client can still fetch separately if needed */ }

  return {
    success: true,
    token: session.token,
    expiresAt: session.expiresAt,
    user: session.user,
    bootstrap: bootstrap
  };
}

function handleLogout_(payload) {
  const auth = verifyAccess(payload.token);
  if (auth.authorized) {
    writeAudit_(auth.user, 'LOGOUT', 'Signed out');
  }
  deleteSession_(payload.token);
  return { success: true };
}

function ensureUsersEmailColumn_() {
  const sh = getSheet_('Users');
  const lastCol = Math.max(1, sh.getLastColumn());
  const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  if (headers.indexOf('Email') === -1) {
    sh.getRange(1, lastCol + 1).setValue('Email').setFontWeight('bold').setBackground('#2B2926').setFontColor('#FFFFFF');
  }
}

function handleSignup_(payload) {
  if (!isDatabaseInitialized_()) {
    return { success: false, error: 'Database is not initialized yet. Please contact the Family Admin.' };
  }

  ensureFamiliesReady_();
  ['SheetID', 'VaultFolderID', 'OwnerEmail'].forEach(function (col) {
    ensureColumnExists_('Families', col);
  });
  ensureUsersEmailColumn_();
  const fullName = sanitizeSheetText_(payload.fullName);
  const username = String(payload.username || '').trim().toLowerCase();
  const email = String(payload.email || '').trim().toLowerCase();
  const pin = String(payload.pin || '').trim();
  const familyMode = String(payload.familyMode || 'create').trim().toLowerCase(); // 'create' or 'join'
  const familyName = sanitizeSheetText_(payload.familyName || '');
  const joinCode = String(payload.joinCode || '').trim().toUpperCase();
  const requestedRole = String(payload.requestedRole || 'CO_CAREGIVER').trim().toUpperCase();

  if (!fullName || !username || !email || !pin) {
    return { success: false, error: 'Full Name, Username, Email, and PIN are all required.' };
  }
  if (!/^[a-z0-9._-]{3,24}$/.test(username)) {
    return { success: false, error: 'Username must be 3-24 characters (lowercase letters, numbers, ., _, -).' };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { success: false, error: 'Please enter a valid email address.' };
  }
  if (pin.length < 4 || pin.length > 16) {
    return { success: false, error: 'PIN / Password must be 4-16 characters.' };
  }

  let resolvedRole = 'ADMIN';
  let targetFamilyId = '';
  let targetFamilyName = '';
  if (familyMode === 'join') {
    if (!joinCode) {
      return { success: false, error: 'Please enter your Family Join Code (e.g. CB-DEMO).' };
    }
    const fam = readTable_('Families').find(function (f) {
      return String(f.JoinCode || '').trim().toUpperCase() === joinCode && String(f.Status || 'ACTIVE').toUpperCase() === 'ACTIVE';
    });
    if (!fam) {
      return { success: false, error: 'Family Join Code "' + joinCode + '" was not found or is inactive.' };
    }
    targetFamilyId = String(fam.FamilyID);
    targetFamilyName = String(fam.FamilyName || '');
    // Security: Joiners can NEVER become ADMIN via self-signup
    resolvedRole = ['CO_CAREGIVER', 'PARENT', 'ATTENDANT'].indexOf(requestedRole) !== -1
      ? requestedRole
      : 'CO_CAREGIVER';
  } else {
    targetFamilyName = familyName || (fullName + ' Family Care');
    resolvedRole = 'ADMIN'; // Creator becomes ADMIN strictly of their OWN new FamilyID
  }

  const users = readTable_('Users');
  if (users.some(function (u) { return String(u.Username || '').trim().toLowerCase() === username; })) {
    return { success: false, error: 'Username "' + username + '" is already taken.' };
  }
  if (users.some(function (u) { return String(u.Email || '').trim().toLowerCase() === email; })) {
    return { success: false, error: 'An account with this email already exists. Try Sign In or Forgot PIN.' };
  }

  const cache = CacheService.getScriptCache();
  const coolKey = 'CB_SU_COOL_' + email;
  if (cache.get(coolKey)) {
    return { success: false, error: 'Please wait 60 seconds before requesting another verification code.' };
  }

  const otp = String(Math.floor(100000 + Math.random() * 900000));
  const otpKey = 'CB_SU_OTP_' + email;
  const pendingPayload = {
    fullName: fullName,
    username: username,
    email: email,
    pinHash: hashPin_(pin),
    role: resolvedRole,
    familyMode: familyMode,
    familyId: targetFamilyId,
    familyName: targetFamilyName,
    joinCode: joinCode,
    otpHash: hashPin_(otp),
    attempts: 0,
    expiresAt: Date.now() + 900000 // 15 minutes
  };

  cache.put(otpKey, JSON.stringify(pendingPayload), 900);
  cache.put(coolKey, '1', 60);

  try {
    MailApp.sendEmail({
      to: email,
      subject: 'CareBridge — Email Verification Code (' + otp + ')',
      body: [
        'Hello ' + fullName + ',',
        '',
        'Your 6-digit CareBridge email verification code is: ' + otp,
        '',
        familyMode === 'join'
          ? 'This will join family "' + targetFamilyName + '" as ' + resolvedRole + '.'
          : 'This will create your new private family hub: "' + targetFamilyName + '".',
        'This code expires in 15 minutes.',
        '',
        'If you did not request this account, you can safely ignore this email.'
      ].join('\n')
    });
  } catch (err) {
    cache.remove(otpKey);
    cache.remove(coolKey);
    return { success: false, error: 'Could not send verification email: ' + (err.message || err) };
  }

  return {
    success: true,
    otpSent: true,
    email: email,
    message: '6-digit verification code sent to ' + email + '. Enter it below to finish signup.'
  };
}

function handleVerifySignupOtp_(payload) {
  if (!isDatabaseInitialized_()) {
    return { success: false, error: 'Database is not initialized yet.' };
  }

  ensureFamiliesReady_();
  ['SheetID', 'VaultFolderID', 'OwnerEmail'].forEach(function (col) {
    ensureColumnExists_('Families', col);
  });
  ensureUsersEmailColumn_();
  const email = String(payload.email || '').trim().toLowerCase();
  const otp = String(payload.otp || '').trim();

  if (!email || !/^\d{6}$/.test(otp)) {
    return { success: false, error: 'Please enter your email and the exact 6-digit verification code.' };
  }

  const cache = CacheService.getScriptCache();
  const otpKey = 'CB_SU_OTP_' + email;
  const raw = cache.get(otpKey);
  if (!raw) {
    return { success: false, error: 'Verification code expired or not found. Please submit Sign Up again.' };
  }

  const rec = JSON.parse(raw);
  if (Date.now() > Number(rec.expiresAt)) {
    cache.remove(otpKey);
    return { success: false, error: 'Verification code expired. Please request a new code.' };
  }
  if (!verifyPin_(otp, rec.otpHash)) {
    rec.attempts = (rec.attempts || 0) + 1;
    if (rec.attempts >= 5) {
      cache.remove(otpKey);
      return { success: false, error: 'Too many invalid attempts. Please submit Sign Up again.' };
    }
    cache.put(otpKey, JSON.stringify(rec), 900);
    return { success: false, error: 'Incorrect verification code. (' + (5 - rec.attempts) + ' attempts left)' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { success: false, error: 'System busy. Please try again in a moment.' };
  }

  try {
    const users = readTable_('Users');
    if (users.some(function (u) { return String(u.Username || '').trim().toLowerCase() === rec.username; })) {
      cache.remove(otpKey);
      return { success: false, error: 'Username was just taken. Please try another username.' };
    }
    if (users.some(function (u) { return String(u.Email || '').trim().toLowerCase() === rec.email; })) {
      cache.remove(otpKey);
      return { success: false, error: 'Email is already registered. Please sign in.' };
    }

    let finalFamilyId = rec.familyId;
    let finalFamilyName = rec.familyName;
    let finalJoinCode = rec.joinCode;

    if (rec.familyMode !== 'join' || !finalFamilyId) {
      // Create a brand-new isolated Family record + dedicated Google Sheet + share with Admin Gmail!
      finalFamilyId = generateId_('FAM');
      const fams = readTable_('Families');
      finalJoinCode = generateJoinCode_();
      let tries = 0;
      while (fams.some(function (f) { return String(f.JoinCode) === finalJoinCode; }) && tries < 10) {
        finalJoinCode = generateJoinCode_();
        tries++;
      }
      finalFamilyName = rec.familyName || (rec.fullName + ' Family Care');

      // Provision a separate Google Sheet & Drive vault and share it with rec.email
      const provisioned = provisionFamilySpreadsheet_(finalFamilyName, rec.email, finalJoinCode);
      appendObjectRow_('Families', {
        FamilyID: finalFamilyId,
        FamilyName: finalFamilyName,
        JoinCode: finalJoinCode,
        CreatedBy: rec.username,
        CreatedAt: new Date().toISOString(),
        Status: 'ACTIVE',
        SheetID: provisioned.sheetId,
        VaultFolderID: provisioned.vaultFolderId,
        OwnerEmail: rec.email
      });
      // Immediately route subsequent writes (like AuditLogs / Parent profile) to the new family sheet
      setActiveFamily_(finalFamilyId);
      rec._sheetUrl = provisioned.sheetUrl;
      rec._sharedOk = provisioned.sharedOk;
    } else {
      setActiveFamily_(finalFamilyId);
    }

    let autoLinkedParents = 'ALL';
    if (rec.familyMode === 'join' && rec.role === 'PARENT') {
      // Automatically create a tracked profile in Parents sheet only when a PARENT joins
      const syncedId = syncMemberProfileRow_(
        { FullName: rec.fullName, Username: rec.username, Role: rec.role, LinkedParentIDs: 'ALL', Status: 'ACTIVE' },
        finalFamilyId,
        'Auto-added on signup (Parent · Join Code ' + finalJoinCode + ')'
      );
      if (syncedId) {
        autoLinkedParents = String(syncedId);
      }
    }

    const newUser = {
      UserID: generateId_('USR'),
      Username: rec.username,
      FullName: rec.fullName,
      PinHash: rec.pinHash,
      Role: rec.role,
      LinkedParentIDs: autoLinkedParents,
      Status: 'ACTIVE',
      LastLogin: '',
      Email: rec.email,
      FamilyID: finalFamilyId
    };
    appendObjectRow_('Users', newUser);
    cache.remove(otpKey);
    bumpSyncVersion_(); // Force Admin's dashboard/settings to auto-fetch the new member & parent profile!
    writeAudit_({ username: rec.username, role: rec.role, familyId: finalFamilyId }, 'SIGNUP_VERIFIED_ACTIVE',
      rec.familyMode === 'join' ? ('Joined family ' + finalJoinCode) : ('Created family ' + finalFamilyName + ' (' + finalJoinCode + ')'));

    // Email user their new Join Code if they created a family
    if (rec.familyMode !== 'join') {
      try {
        MailApp.sendEmail({
          to: rec.email,
          subject: 'Welcome to CareBridge — Your Family Join Code: ' + finalJoinCode,
          body: [
            'Hello ' + rec.fullName + ',',
            '',
            'Your private family hub "' + finalFamilyName + '" is ready!',
            'Share this Join Code with your parents, siblings, or home attendant so they can join your private family:',
            '',
            'Family Join Code: ' + finalJoinCode,
            rec._sheetUrl ? ('Your Private Google Sheet: ' + rec._sheetUrl) : '',
            rec._sharedOk ? '(Editor access has been shared directly with your email address.)' : '',
            '',
            'You can always view your Join Code inside Users & RBAC.'
          ].join('\n')
        });
      } catch (mailErr) { /* non-fatal */ }
    }

    const session = createSession_(newUser);
    let bootstrap = null;
    try {
      const bootRes = handleGetBootstrap_({ token: session.token });
      if (bootRes && bootRes.success) bootstrap = bootRes;
    } catch (e) { /* client can fetch separately if needed */ }

    return {
      success: true,
      autoApproved: true,
      username: rec.username,
      familyJoinCode: finalJoinCode,
      familyName: finalFamilyName,
      token: session.token,
      expiresAt: session.expiresAt,
      user: session.user,
      bootstrap: bootstrap,
      message: rec.familyMode === 'join'
        ? ('Joined "' + finalFamilyName + '"! Signing you in...')
        : ('Family created! Join Code: ' + finalJoinCode + ' — signing you in...')
    };
  } finally {
    lock.releaseLock();
  }
}

function handleRequestPinReset_(payload) {
  if (!isDatabaseInitialized_()) {
    return { success: false, error: 'Database is not initialized yet.' };
  }
  ensureUsersEmailColumn_();

  const identifier = String(payload.identifier || '').trim().toLowerCase();
  if (!identifier) {
    return { success: false, error: 'Please enter your username or registered email.' };
  }

  const neutralMsg = 'If an active account with a registered email matches, a 6-digit reset code has been sent.';
  const users = readTable_('Users');
  const user = users.find(function (u) {
    return String(u.Username || '').trim().toLowerCase() === identifier ||
      (u.Email && String(u.Email).trim().toLowerCase() === identifier);
  });

  if (!user || !user.Email || String(user.Status).toUpperCase() === 'INACTIVE') {
    return { success: true, message: neutralMsg };
  }

  const cache = CacheService.getScriptCache();
  const coolKey = 'CB_OTP_COOL_' + user.UserID;
  if (cache.get(coolKey)) {
    return { success: false, error: 'Please wait 60 seconds before requesting another reset code.' };
  }

  const otp = String(Math.floor(100000 + Math.random() * 900000));
  const otpKey = 'CB_OTP_' + user.UserID;
  cache.put(otpKey, JSON.stringify({
    otpHash: hashPin_(otp),
    userId: user.UserID,
    username: user.Username,
    attempts: 0,
    expiresAt: Date.now() + 600000
  }), 600);
  cache.put(coolKey, '1', 60);

  try {
    MailApp.sendEmail({
      to: String(user.Email).trim(),
      subject: 'CareBridge Family Health Hub — PIN Reset Code',
      body: [
        'Hello ' + (user.FullName || user.Username) + ',',
        '',
        'Your 6-digit CareBridge PIN reset code is: ' + otp,
        '',
        'This code expires in 10 minutes. If you did not request a reset, you can safely ignore this email.'
      ].join('\n')
    });
    writeAudit_({ username: user.Username, role: user.Role }, 'PIN_RESET_OTP_SENT', 'Sent 6-digit reset OTP to registered email');
  } catch (err) {
    return { success: false, error: 'Could not send email OTP: ' + (err.message || err) };
  }

  return { success: true, message: neutralMsg };
}

function handleConfirmPinReset_(payload) {
  if (!isDatabaseInitialized_()) {
    return { success: false, error: 'Database is not initialized yet.' };
  }
  ensureUsersEmailColumn_();

  const identifier = String(payload.identifier || '').trim().toLowerCase();
  const otp = String(payload.otp || '').trim();
  const newPin = String(payload.newPin || '').trim();

  if (!identifier || !otp || !newPin) {
    return { success: false, error: 'Username/Email, 6-digit code, and new PIN are required.' };
  }
  if (!/^\d{6}$/.test(otp)) {
    return { success: false, error: 'Reset code must be exactly 6 digits.' };
  }
  if (newPin.length < 4 || newPin.length > 16) {
    return { success: false, error: 'New PIN / Password must be 4-16 characters.' };
  }

  const users = readTable_('Users');
  const user = users.find(function (u) {
    return String(u.Username || '').trim().toLowerCase() === identifier ||
      (u.Email && String(u.Email).trim().toLowerCase() === identifier);
  });
  if (!user) {
    return { success: false, error: 'Invalid reset code or account.' };
  }

  const cache = CacheService.getScriptCache();
  const otpKey = 'CB_OTP_' + user.UserID;
  const raw = cache.get(otpKey);
  if (!raw) {
    return { success: false, error: 'Reset code expired or not requested. Please request a new code.' };
  }

  const rec = JSON.parse(raw);
  if (Date.now() > Number(rec.expiresAt)) {
    cache.remove(otpKey);
    return { success: false, error: 'Reset code expired. Please request a new code.' };
  }
  if (!verifyPin_(otp, rec.otpHash)) {
    rec.attempts = (rec.attempts || 0) + 1;
    if (rec.attempts >= 5) {
      cache.remove(otpKey);
      return { success: false, error: 'Too many invalid attempts. Please request a new reset code.' };
    }
    cache.put(otpKey, JSON.stringify(rec), 600);
    return { success: false, error: 'Incorrect reset code. (' + (5 - rec.attempts) + ' attempts left)' };
  }

  user.PinHash = hashPin_(newPin);
  updateObjectRow_('Users', user._rowIndex, user);
  cache.remove(otpKey);
  cache.remove(APP_CONSTANTS.FAIL_CACHE_PREFIX + String(user.Username).toLowerCase());
  cache.remove(APP_CONSTANTS.LOCK_CACHE_PREFIX + String(user.Username).toLowerCase());
  revokeUserSessions_(user.UserID);
  writeAudit_({ username: user.Username, role: user.Role }, 'PIN_RESET_OTP', 'PIN reset successfully via email OTP');

  return { success: true, message: 'PIN updated successfully! You can now sign in with your new PIN.' };
}

function handleGetUsers_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  ensureFamiliesReady_();
  ['SheetID', 'VaultFolderID', 'OwnerEmail'].forEach(function (col) {
    ensureColumnExists_('Families', col);
  });
  ensureUsersEmailColumn_();
  const users = readTable_('Users')
    .filter(function (u) { return belongsToFamily_(u, auth.user); })
    .map(function (u) {
      return {
        UserID: u.UserID,
        Username: u.Username,
        FullName: u.FullName,
        Email: u.Email || '',
        Role: u.Role,
        LinkedParentIDs: u.LinkedParentIDs,
        Status: u.Status,
        LastLogin: u.LastLogin
      };
    });

  const logs = readTable_('AuditLogs')
    .filter(function (l) { return belongsToFamily_(l, auth.user); });
  const recentLogs = logs.slice(-60).reverse().map(function (l) {
    return {
      Timestamp: l.Timestamp,
      Username: l.Username,
      Role: l.Role,
      Action: l.Action,
      Details: l.Details
    };
  });

  const fam = getFamilyInfo_(auth.user.familyId);
  return {
    success: true,
    family: { familyId: fam.FamilyID, familyName: fam.FamilyName, joinCode: fam.JoinCode },
    users: users,
    auditLogs: recentLogs
  };
}

function handleSaveUser_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  ensureUsersEmailColumn_();
  const data = payload.user || {};
  const username = String(data.Username || '').trim().toLowerCase();
  const fullName = String(data.FullName || '').trim();
  const email = String(data.Email || '').trim().toLowerCase();
  const role = String(data.Role || '').trim().toUpperCase();
  const status = String(data.Status || 'ACTIVE').trim().toUpperCase();
  const linked = String(data.LinkedParentIDs || 'ALL').trim();
  const newPin = String(data.Pin || '').trim();

  if (!username || !fullName) {
    return { success: false, error: 'Username and Full Name are required.' };
  }
  if (['ADMIN', 'PARENT', 'CO_CAREGIVER', 'ATTENDANT'].indexOf(role) === -1) {
    return { success: false, error: 'Invalid role specified.' };
  }

  const users = readTable_('Users');
  const existing = data.UserID
    ? users.find(function (u) { return String(u.UserID) === String(data.UserID) && belongsToFamily_(u, auth.user); })
    : users.find(function (u) { return String(u.Username).toLowerCase() === username && belongsToFamily_(u, auth.user); });

  // Prevent duplicate usernames across different user records
  const duplicate = users.find(function (u) {
    return String(u.Username).toLowerCase() === username && (!existing || String(u.UserID) !== String(existing.UserID));
  });
  if (duplicate) {
    return { success: false, error: 'Username "' + username + '" is already in use by another account.' };
  }

  if (existing) {
    // Prevent deactivating or demoting last active ADMIN
    const isCurrentlyActiveAdmin = existing.Role === 'ADMIN' && existing.Status === 'ACTIVE';
    const willBeInactiveOrDemoted = role !== 'ADMIN' || status !== 'ACTIVE';
    if (isCurrentlyActiveAdmin && willBeInactiveOrDemoted) {
      const activeAdmins = users.filter(function (u) {
        return u.Role === 'ADMIN' && u.Status === 'ACTIVE';
      });
      if (activeAdmins.length <= 1) {
        return { success: false, error: 'Cannot deactivate or demote the last active ADMIN account.' };
      }
    }
    const permChanged = existing.Role !== role || existing.Status !== status ||
      String(existing.LinkedParentIDs || 'ALL') !== (linked || 'ALL') || Boolean(newPin);
    existing.Username = username;
    existing.FullName = sanitizeSheetText_(fullName);
    existing.Email = email;
    existing.Role = role;
    existing.LinkedParentIDs = linked || 'ALL';
    existing.Status = status;
    if (newPin) {
      if (newPin.length < 4) return { success: false, error: 'PIN must be at least 4 digits/characters.' };
      existing.PinHash = hashPin_(newPin);
    }
    updateObjectRow_('Users', existing._rowIndex, existing);
    // Ensure any newly activated or updated PARENT has a tracked profile row
    if (status === 'ACTIVE' && role === 'PARENT') {
      syncMemberProfileRow_(existing, auth.user.familyId, 'Auto-synced via Users & RBAC (Parent)');
    }
    bumpSyncVersion_();
    // Immediately revoke existing tokens when role, status, scope, or PIN changes
    if (permChanged) {
      revokeUserSessions_(existing.UserID);
    }
    writeAudit_(auth.user, 'USER_UPDATED', 'Updated user ' + username + ' (' + role + ', ' + status + ')');
    return { success: true, userId: existing.UserID, message: permChanged ? 'User updated. Existing sessions revoked for security.' : 'User account updated.' };
  }

  if (!newPin || newPin.length < 4) {
    return { success: false, error: 'A PIN (at least 4 digits) is required for a new user.' };
  }
  const newUser = {
    UserID: generateId_('USR'),
    Username: username,
    FullName: sanitizeSheetText_(fullName),
    PinHash: hashPin_(newPin),
    Role: role,
    LinkedParentIDs: linked || 'ALL',
    Status: status,
    LastLogin: '',
    Email: email,
    FamilyID: auth.user.familyId
  };
  if (status === 'ACTIVE' && role === 'PARENT') {
    const syncedId = syncMemberProfileRow_(newUser, auth.user.familyId, 'Auto-added via Users & RBAC (Parent)');
    if ((!linked || linked.toUpperCase() === 'NONE') && syncedId) {
      newUser.LinkedParentIDs = String(syncedId);
    }
  }
  appendObjectRow_('Users', newUser);
  bumpSyncVersion_();
  writeAudit_(auth.user, 'USER_CREATED', 'Created user ' + username + ' (' + role + ')');
  return { success: true, userId: newUser.UserID, message: 'New user created.' };
}

/* ============================================================================
 * BOOTSTRAP & PARENT PROFILE ENDPOINTS
 * ============================================================================ */

function computeMedicineMetrics_(med) {
  const stockQty = Number(med.StockQty || 0);
  const dosesPerDay = Number(med.DosesPerDay || 1);
  const alertDays = Number(med.RefillAlertDays || 5);
  const daysRemaining = dosesPerDay > 0 ? Math.floor(stockQty / dosesPerDay) : 999;
  let refillStatus = 'OK';
  if (stockQty <= 0) refillStatus = 'OUT_OF_STOCK';
  else if (daysRemaining <= alertDays) refillStatus = 'REFILL_SOON';

  const copy = {};
  Object.keys(med).forEach(function (k) {
    if (k !== '_rowIndex') copy[k] = med[k];
  });
  copy.StockQty = stockQty;
  copy.DosesPerDay = dosesPerDay;
  copy.RefillAlertDays = alertDays;
  copy.slots = safeParseJsonArray_(med.SlotsJSON);
  copy.daysRemaining = daysRemaining;
  copy.refillStatus = refillStatus;
  return copy;
}

function getSlotPastGrace_(slotName, graceMins, tz) {
  const endHour = APP_CONSTANTS.SLOT_END_HOURS[slotName] || 22;
  const now = new Date();
  const h = Number(Utilities.formatDate(now, tz, 'H'));
  const m = Number(Utilities.formatDate(now, tz, 'm'));
  const currentMins = h * 60 + m;
  const deadlineMins = endHour * 60 + (Number(graceMins) || 90);
  return currentMins > deadlineMins;
}

function handleGetBootstrap_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN', 'PARENT', 'CO_CAREGIVER', 'ATTENDANT']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const user = auth.user;
  const syncVersion = getSyncVersion_();

  // Fast-path 1: Client already has the exact latest data snapshot (no sheet read!)
  if (payload && payload.knownVersion && String(payload.knownVersion) === syncVersion) {
    return {
      success: true,
      notModified: true,
      syncVersion: syncVersion
    };
  }

  // Fast-path 2: Serve pre-built bootstrap JSON from ScriptCache (isolated by familyId!)
  ensureFamiliesReady_();
  ['SheetID', 'VaultFolderID', 'OwnerEmail'].forEach(function (col) {
    ensureColumnExists_('Families', col);
  });
  const cache = CacheService.getScriptCache();
  const safeFam = String(user.familyId || APP_CONSTANTS.DEFAULT_FAMILY_ID).replace(/[^a-zA-Z0-9_-]/g, '');
  const safeScope = String(user.linkedParentIds || 'ALL').replace(/[^a-zA-Z0-9,_-]/g, '');
  const bootKey = (APP_CONSTANTS.BOOT_CACHE_PREFIX + safeFam + '_' + user.role + '_' + safeScope + '_' + syncVersion).slice(0, 240);
  if (!payload || !payload.forceRefresh) {
    try {
      const cachedJson = cache.get(bootKey);
      if (cachedJson) {
        const parsed = JSON.parse(cachedJson);
        parsed.user = user;
        parsed.cached = true;
        return parsed;
      }
    } catch (e) { /* fall through to fresh build */ }
  }

  const rawSettings = getSettingsMap_();
  const tz = rawSettings.timezone || 'Asia/Kolkata';
  const graceMins = Number(rawSettings.missed_dose_grace_mins || 90);
  const todayStr = formatDateYMD_(new Date(), tz);
  const cutoff14 = addDaysYMD_(-14, tz);
  const cutoff90 = addDaysYMD_(-90, tz);

  // Public-safe settings (exclude internal secrets)
  const safeSettings = {
    family_name: rawSettings.family_name || 'CareBridge Family Health Hub',
    emergency_primary_name: rawSettings.emergency_primary_name || 'Primary Caregiver',
    emergency_primary_phone: rawSettings.emergency_primary_phone || '',
    local_pharmacy_name: rawSettings.local_pharmacy_name || 'Local Pharmacy',
    local_pharmacy_whatsapp: rawSettings.local_pharmacy_whatsapp || '',
    default_refill_alert_days: Number(rawSettings.default_refill_alert_days || 5),
    missed_dose_grace_mins: graceMins,
    timezone: tz,
    caregiver_timezone: rawSettings.caregiver_timezone || tz,
    enable_email_digest: rawSettings.enable_email_digest === 'true',
    digest_email: user.role === 'ADMIN' ? (rawSettings.digest_email || '') : '',
    enable_morning_pulse: rawSettings.enable_morning_pulse === 'true',
    morning_pulse_hour: Number(rawSettings.morning_pulse_hour || 10),
    morning_pulse_email: user.role === 'ADMIN' ? (rawSettings.morning_pulse_email || '') : '',
    enable_missed_dose_alerts: rawSettings.enable_missed_dose_alerts === 'true',
    missed_dose_alert_email: user.role === 'ADMIN' ? (rawSettings.missed_dose_alert_email || '') : '',
    missed_dose_last_sent: user.role === 'ADMIN' ? (rawSettings.missed_dose_last_sent || '') : ''
  };

  // Scope parents strictly to user's own FamilyID + linkedParentIds on server
  const famInfo = getFamilyInfo_(user.familyId);
  const famUsers = readTable_('Users').filter(function (u) {
    return belongsToFamily_(u, user);
  });

  // Build dynamic name -> user lookup so every tracked profile carries accurate MemberRole & RoleLabel
  const userByName = {};
  famUsers.forEach(function (u) {
    const nm = String(u.FullName || '').trim().toLowerCase();
    if (nm) userByName[nm] = u;
  });

  // Auto-sync any ACTIVE non-Admin member created earlier (e.g. before auto-sync) who is missing a profile row
  let rawParents = readTable_('Parents').filter(function (p) {
    return belongsToFamily_(p, user);
  });
  let activeParentsRaw = rawParents.filter(function (p) {
    return String(p.Status || 'ACTIVE').toUpperCase() !== 'INACTIVE';
  });

  if (user.role === 'ADMIN' || user.role === 'CO_CAREGIVER') {
    let addedMissing = false;
    famUsers.forEach(function (u) {
      const r = String(u.Role || '').trim().toUpperCase();
      if (String(u.Status || '').toUpperCase() !== 'ACTIVE') return;
      if (r !== 'PARENT') return;
      const alreadyExists = rawParents.some(function (p) {
        return String(p.FullName || '').trim().toLowerCase() === String(u.FullName || '').trim().toLowerCase();
      });
      if (alreadyExists || userAlreadyMappedToParents_(u, activeParentsRaw)) return;
      const createdId = syncMemberProfileRow_(u, user.familyId, 'Auto-synced member (Parent)');
      if (createdId) addedMissing = true;
    });
    if (addedMissing) {
      rawParents = readTable_('Parents').filter(function (p) { return belongsToFamily_(p, user); });
      activeParentsRaw = rawParents.filter(function (p) {
        return String(p.Status || 'ACTIVE').toUpperCase() !== 'INACTIVE';
      });
    }
  }

  const parents = activeParentsRaw
    .filter(function (p) { return canAccessParent(user, p.ParentID); })
    .map(function (p) {
      const clean = stripRowIndex_(p);
      const matchedUser = userByName[String(clean.FullName || '').trim().toLowerCase()];
      const inferredRole = matchedUser
        ? String(matchedUser.Role || 'PARENT').trim().toUpperCase()
        : (/attendant|nurse/i.test(String(clean.ConditionsNote || '') + ' ' + String(clean.FullName || ''))
          ? 'ATTENDANT'
          : (/co[- ]?caregiver|sibling/i.test(String(clean.ConditionsNote || '') + ' ' + String(clean.FullName || ''))
            ? 'CO_CAREGIVER'
            : 'PARENT'));
      const displayLabel = resolveMemberRelationLabel_(clean.FullName, inferredRole, clean.RelationLabel);
      clean.MemberRole = inferredRole;
      clean.RoleLabel = formatRoleLabel_(inferredRole);
      clean.DisplayLabel = displayLabel;
      clean.RelationLabel = displayLabel;
      return clean;
    })
    // Keep Top Bar Switcher, Daily Routine & Parents list strictly to PARENT profiles
    .filter(function (p) { return p.MemberRole === 'PARENT'; });

  safeSettings.family_name = famInfo.FamilyName || safeSettings.family_name;
  safeSettings.family_join_code = famInfo.JoinCode || '';
  safeSettings.family_sheet_url = (user.role === 'ADMIN' && famInfo.SheetID)
    ? ('https://docs.google.com/spreadsheets/d/' + famInfo.SheetID + '/edit')
    : '';

  const allowedParentSet = {};
  parents.forEach(function (p) { allowedParentSet[p.ParentID] = p; });

  // Active medicines
  const medicines = readTable_('Medicines')
    .filter(function (m) {
      return String(m.Status || 'ACTIVE').toUpperCase() === 'ACTIVE' && !!allowedParentSet[m.ParentID];
    })
    .map(computeMedicineMetrics_);

  // Dose logs (last 14 days)
  const doseLogs = readTable_('DoseLogs')
    .filter(function (l) { return !!allowedParentSet[l.ParentID] && String(l.Date) >= cutoff14; })
    .map(stripRowIndex_);

  const todayLogsMap = {};
  doseLogs.forEach(function (l) {
    if (String(l.Date) === todayStr) {
      todayLogsMap[l.ParentID + '|' + l.MedicineID + '|' + l.Slot] = l;
    }
  });

  // Expand today's checklist
  const todayChecklist = [];
  medicines.forEach(function (med) {
    const slots = med.slots.length > 0 ? med.slots : ['Morning'];
    const parent = allowedParentSet[med.ParentID];
    slots.forEach(function (slot) {
      const key = med.ParentID + '|' + med.MedicineID + '|' + slot;
      const log = todayLogsMap[key];
      const status = log ? String(log.Status).toUpperCase() : 'PENDING';
      const pastGrace = status === 'PENDING' && getSlotPastGrace_(slot, graceMins, tz);
      todayChecklist.push({
        key: key,
        Date: todayStr,
        ParentID: med.ParentID,
        ParentLabel: parent ? parent.RelationLabel : med.ParentID,
        ParentName: parent ? parent.FullName : med.ParentID,
        MedicineID: med.MedicineID,
        MedicineName: med.MedicineName,
        DosageLabel: med.DosageLabel,
        PurposeTag: med.PurposeTag,
        MealTiming: med.MealTiming,
        PillColorName: med.PillColorName,
        PillColorHex: med.PillColorHex,
        PillShape: med.PillShape,
        ImageURL: med.ImageURL,
        StockQty: med.StockQty,
        StockUnit: med.StockUnit,
        refillStatus: med.refillStatus,
        daysRemaining: med.daysRemaining,
        Slot: slot,
        Status: status,
        PAST_GRACE: pastGrace,
        ActionTime: log ? log.ActionTime : '',
        MarkedBy: log ? log.MarkedBy : '',
        Notes: log ? log.Notes : '',
        LogID: log ? log.LogID : ''
      });
    });
  });

  todayChecklist.sort(function (a, b) {
    const sa = APP_CONSTANTS.SLOT_ORDER.indexOf(a.Slot);
    const sb = APP_CONSTANTS.SLOT_ORDER.indexOf(b.Slot);
    if (sa !== sb) return sa - sb;
    return String(a.MedicineName).localeCompare(String(b.MedicineName));
  });

  // Vitals (last 90 days)
  const vitals = readTable_('Vitals')
    .filter(function (v) { return !!allowedParentSet[v.ParentID] && String(v.Date) >= cutoff90; })
    .map(stripRowIndex_)
    .sort(function (a, b) {
      return String(b.Date + b.Timestamp).localeCompare(String(a.Date + a.Timestamp));
    });

  // Strictly omit private Reports & Doctor Visits for ATTENDANT
  let reports = [];
  let appointments = [];
  if (user.role !== 'ATTENDANT') {
    reports = readTable_('Reports')
      .filter(function (r) { return !!allowedParentSet[r.ParentID]; })
      .map(function (r) {
        const clean = stripRowIndex_(r);
        clean.tags = safeParseJsonArray_(r.TagsJSON);
        return clean;
      })
      .sort(function (a, b) { return String(b.Date).localeCompare(String(a.Date)); });

    appointments = readTable_('Appointments')
      .filter(function (a) { return !!allowedParentSet[a.ParentID]; })
      .map(stripRowIndex_)
      .sort(function (a, b) { return String(a.Date).localeCompare(String(b.Date)); });
  }

  const takenCount = todayChecklist.filter(function (c) { return c.Status === 'TAKEN'; }).length;
  const skippedCount = todayChecklist.filter(function (c) { return c.Status === 'SKIPPED'; }).length;
  const pendingCount = todayChecklist.filter(function (c) { return c.Status === 'PENDING'; }).length;
  const overdueCount = todayChecklist.filter(function (c) { return c.PAST_GRACE; }).length;
  const lowStockCount = medicines.filter(function (m) {
    return m.refillStatus === 'REFILL_SOON' || m.refillStatus === 'OUT_OF_STOCK';
  }).length;
  const upcomingAppts = appointments.filter(function (a) {
    return a.Status === 'UPCOMING' && String(a.Date) >= todayStr;
  }).length;

  // Daily Routine (last 14 days) + walk streaks per parent
  const dailyRoutines = readTable_('DailyRoutine')
    .filter(function (d) { return !!allowedParentSet[d.ParentID] && String(d.Date) >= cutoff14; })
    .map(function (d) {
      const clean = stripRowIndex_(d);
      clean.WaterGlasses = Number(d.WaterGlasses || 0);
      clean.WalkMinutes = Number(d.WalkMinutes || 0);
      try {
        clean.meals = JSON.parse(String(d.MealsJSON || '{}'));
      } catch (e) { clean.meals = {}; }
      return clean;
    });

  const walkStreaks = {};
  parents.forEach(function (p) {
    walkStreaks[p.ParentID] = computeWalkStreak_(dailyRoutines, p.ParentID, tz);
  });

  // Family members list for Admin / Co-Caregiver overview (excludes PinHash, strictly scoped to own FamilyID)
  let familyMembers = [];
  if (user.role === 'ADMIN' || user.role === 'CO_CAREGIVER') {
    familyMembers = famUsers.map(function (u) {
      const r = String(u.Role || 'PARENT').trim().toUpperCase();
      return {
        UserID: u.UserID,
        Username: u.Username,
        FullName: u.FullName,
        Email: u.Email || '',
        Role: r,
        RoleLabel: formatRoleLabel_(r),
        DisplayLabel: resolveMemberRelationLabel_(u.FullName || u.Username, r, ''),
        LinkedParentIDs: u.LinkedParentIDs,
        Status: u.Status,
        LastLogin: u.LastLogin
      };
    });
  }

  const result = {
    success: true,
    notModified: false,
    cached: false,
    syncVersion: syncVersion,
    today: todayStr,
    user: user,
    settings: safeSettings,
    parents: parents,
    familyMembers: familyMembers,
    medicines: user.role === 'ATTENDANT' ? [] : medicines,
    todayChecklist: todayChecklist,
    doseLogs: doseLogs,
    dailyRoutines: dailyRoutines,
    walkStreaks: walkStreaks,
    vitals: vitals,
    reports: reports,
    appointments: appointments,
    summaryStats: {
      totalParents: parents.length,
      totalMedicines: medicines.length,
      todayTotal: todayChecklist.length,
      todayTaken: takenCount,
      todaySkipped: skippedCount,
      todayPending: pendingCount,
      todayOverdue: overdueCount,
      lowStockCount: lowStockCount,
      upcomingAppointments: upcomingAppts,
      totalReports: reports.length
    }
  };

  // Cache compact response for ultra-fast subsequent fetches (<100KB ScriptCache limit)
  try {
    const serialized = JSON.stringify(result);
    if (serialized.length < 95000) {
      cache.put(bootKey, serialized, APP_CONSTANTS.BOOT_CACHE_TTL_SEC);
    }
  } catch (e) { /* ignore cache write limits */ }

  return result;
}

function stripRowIndex_(obj) {
  const out = {};
  Object.keys(obj).forEach(function (k) {
    if (k !== '_rowIndex') out[k] = obj[k];
  });
  return out;
}

function handleSaveParent_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const d = payload.parent || {};
  const fullName = String(d.FullName || '').trim();
  const relation = String(d.RelationLabel || '').trim();
  if (!fullName || !relation) {
    return { success: false, error: 'Parent Full Name and Relation Label are required.' };
  }

  const nowIso = new Date().toISOString();
  const parents = readTable_('Parents');
  const existing = d.ParentID
    ? parents.find(function (p) { return String(p.ParentID) === String(d.ParentID) && belongsToFamily_(p, auth.user); })
    : null;

  const record = {
    ParentID: existing ? existing.ParentID : generateId_('PAR'),
    FullName: fullName,
    RelationLabel: relation,
    Age: d.Age !== '' && d.Age !== undefined ? Number(d.Age) : '',
    Gender: String(d.Gender || '').trim(),
    BloodGroup: String(d.BloodGroup || '').trim(),
    Allergies: String(d.Allergies || '').trim(),
    ConditionsNote: String(d.ConditionsNote || '').trim(),
    PrimaryDoctorName: String(d.PrimaryDoctorName || '').trim(),
    PrimaryDoctorPhone: String(d.PrimaryDoctorPhone || '').trim(),
    HospitalName: String(d.HospitalName || '').trim(),
    EmergencyNote: String(d.EmergencyNote || '').trim(),
    BPTargetSysMax: d.BPTargetSysMax !== '' && d.BPTargetSysMax !== undefined ? Number(d.BPTargetSysMax) : '',
    BPTargetDiaMax: d.BPTargetDiaMax !== '' && d.BPTargetDiaMax !== undefined ? Number(d.BPTargetDiaMax) : '',
    FastingSugarMax: d.FastingSugarMax !== '' && d.FastingSugarMax !== undefined ? Number(d.FastingSugarMax) : '',
    PostMealSugarMax: d.PostMealSugarMax !== '' && d.PostMealSugarMax !== undefined ? Number(d.PostMealSugarMax) : '',
    LastCheckInAt: existing ? existing.LastCheckInAt : '',
    Status: String(d.Status || 'ACTIVE').toUpperCase(),
    UpdatedAt: nowIso,
    FamilyID: auth.user.familyId
  };

  if (existing) {
    updateObjectRow_('Parents', existing._rowIndex, record);
    writeAudit_(auth.user, 'PARENT_UPDATED', 'Updated profile ' + record.ParentID + ' (' + record.FullName + ')');
  } else {
    appendObjectRow_('Parents', record);
    writeAudit_(auth.user, 'PARENT_CREATED', 'Created profile ' + record.ParentID + ' (' + record.FullName + ')');
  }

  bumpSyncVersion_();
  return { success: true, parent: record };
}

function handleParentCheckIn_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN', 'PARENT', 'CO_CAREGIVER']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const parentId = String(payload.parentId || '').trim();
  if (!canAccessParent(auth.user, parentId)) {
    return { success: false, error: 'Unauthorized or insufficient permissions' };
  }

  const parents = readTable_('Parents');
  const existing = parents.find(function (p) { return String(p.ParentID) === parentId && belongsToFamily_(p, auth.user); });
  if (!existing) return { success: false, error: 'Parent profile not found.' };

  const nowIso = new Date().toISOString();
  existing.LastCheckInAt = nowIso;
  existing.UpdatedAt = nowIso;
  updateObjectRow_('Parents', existing._rowIndex, existing);

  writeAudit_(auth.user, 'PARENT_CHECKIN', 'Confirmed "I am Okay Today" for ' + existing.FullName);
  return { success: true, parentId: parentId, lastCheckInAt: nowIso };
}

/* ============================================================================
 * MEDICINES, DOSE CHECK-OFF & STOCK AUTO-DEDUCTION (WITH LOCKSERVICE)
 * ============================================================================ */

function handleSaveMedicine_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const d = payload.medicine || {};
  const parentId = String(d.ParentID || '').trim();
  const name = String(d.MedicineName || '').trim();
  if (!parentId || !name) {
    return { success: false, error: 'Parent and Medicine Name are required.' };
  }

  const slots = Array.isArray(d.slots) && d.slots.length > 0
    ? d.slots.filter(function (s) { return APP_CONSTANTS.SLOT_ORDER.indexOf(s) !== -1; })
    : ['Morning'];

  const shape = APP_CONSTANTS.ALLOWED_SHAPES.indexOf(d.PillShape) !== -1 ? d.PillShape : 'round';
  const dosesPerDay = d.DosesPerDay ? Math.max(1, Number(d.DosesPerDay)) : slots.length;
  const nowIso = new Date().toISOString();

  const meds = readTable_('Medicines');
  const existing = d.MedicineID
    ? meds.find(function (m) { return String(m.MedicineID) === String(d.MedicineID); })
    : null;

  const record = {
    MedicineID: existing ? existing.MedicineID : generateId_('MED'),
    ParentID: parentId,
    MedicineName: name,
    GenericComposition: String(d.GenericComposition || '').trim(),
    DosageLabel: String(d.DosageLabel || '1 unit').trim(),
    PurposeTag: String(d.PurposeTag || 'Routine').trim(),
    MealTiming: String(d.MealTiming || 'After Food').trim(),
    SlotsJSON: JSON.stringify(slots),
    PillColorName: String(d.PillColorName || 'Soft White').trim(),
    PillColorHex: String(d.PillColorHex || '#F3F4F6').trim(),
    PillShape: shape,
    ImageURL: sanitizeUrl_(d.ImageURL),
    StockQty: Math.max(0, Number(d.StockQty !== undefined ? d.StockQty : 0)),
    StockUnit: String(d.StockUnit || 'Tablets').trim(),
    DosesPerDay: dosesPerDay,
    RefillAlertDays: Math.max(1, Number(d.RefillAlertDays || 5)),
    StartDate: String(d.StartDate || formatDateYMD_(new Date())).trim(),
    EndDate: String(d.EndDate || '').trim(),
    PrescribedBy: sanitizeSheetText_(d.PrescribedBy),
    Instructions: sanitizeSheetText_(d.Instructions),
    Status: String(d.Status || 'ACTIVE').toUpperCase(),
    UpdatedAt: nowIso,
    FamilyID: auth.user.familyId
  };

  if (existing) {
    updateObjectRow_('Medicines', existing._rowIndex, record);
    writeAudit_(auth.user, 'MEDICINE_UPDATED', 'Updated ' + record.MedicineName + ' (' + record.MedicineID + ')');
  } else {
    appendObjectRow_('Medicines', record);
    writeAudit_(auth.user, 'MEDICINE_CREATED', 'Added ' + record.MedicineName + ' for ' + record.ParentID);
  }

  return { success: true, medicine: computeMedicineMetrics_(record) };
}

function handleDeleteMedicine_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const medId = String(payload.medicineId || '').trim();
  const meds = readTable_('Medicines');
  const existing = meds.find(function (m) { return String(m.MedicineID) === medId && belongsToFamily_(m, auth.user); });
  if (!existing) return { success: false, error: 'Medicine record not found.' };

  // Soft-archive to preserve dose history integrity
  existing.Status = 'INACTIVE';
  existing.UpdatedAt = new Date().toISOString();
  updateObjectRow_('Medicines', existing._rowIndex, existing);

  writeAudit_(auth.user, 'MEDICINE_ARCHIVED', 'Archived ' + existing.MedicineName + ' (' + medId + ')');
  return { success: true, medicineId: medId };
}

function handleRestockMedicine_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN', 'CO_CAREGIVER']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const medId = String(payload.medicineId || '').trim();
  const addQty = Math.floor(Number(payload.addQty || 0));
  if (!medId || !isFinite(addQty) || addQty <= 0) {
    return { success: false, error: 'Please enter a positive restock quantity.' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { success: false, error: 'System busy updating stock. Please retry in a moment.' };
  }

  try {
    const meds = readTable_('Medicines');
    const existing = meds.find(function (m) { return String(m.MedicineID) === medId && belongsToFamily_(m, auth.user); });
    if (!existing) return { success: false, error: 'Medicine not found.' };
    if (!canAccessParent(auth.user, existing.ParentID)) {
      return { success: false, error: 'Unauthorized or insufficient permissions' };
    }

    const oldQty = Number(existing.StockQty || 0);
    existing.StockQty = oldQty + addQty;
    existing.UpdatedAt = new Date().toISOString();
    updateObjectRow_('Medicines', existing._rowIndex, existing);

    writeAudit_(
      auth.user,
      'MEDICINE_RESTOCKED',
      existing.MedicineName + ': ' + oldQty + ' -> ' + existing.StockQty + ' (+' + addQty + ')'
    );
    return { success: true, medicine: computeMedicineMetrics_(existing) };
  } finally {
    lock.releaseLock();
  }
}

function handleMarkDose_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN', 'PARENT', 'CO_CAREGIVER', 'ATTENDANT']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const tz = getTimezone_();
  const rawDate = String(payload.date || '').trim();
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : formatDateYMD_(new Date(), tz);
  const parentId = String(payload.parentId || '').trim();
  const medicineId = String(payload.medicineId || '').trim();
  const slot = String(payload.slot || '').trim();
  const newStatus = String(payload.status || 'TAKEN').trim().toUpperCase();
  const notes = sanitizeSheetText_(payload.notes);

  if (!canAccessParent(auth.user, parentId)) {
    return { success: false, error: 'Unauthorized or insufficient permissions' };
  }
  if (APP_CONSTANTS.SLOT_ORDER.indexOf(slot) === -1) {
    return { success: false, error: 'Invalid time slot.' };
  }
  if (['TAKEN', 'SKIPPED', 'PENDING'].indexOf(newStatus) === -1) {
    return { success: false, error: 'Invalid dose status.' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { success: false, error: 'System busy recording dose. Please retry in a moment.' };
  }

  try {
    const meds = readTable_('Medicines');
    const med = meds.find(function (m) {
      return String(m.MedicineID) === medicineId && String(m.ParentID) === parentId && belongsToFamily_(m, auth.user);
    });
    if (!med) return { success: false, error: 'Medicine not found for parent.' };

    const logs = readTable_('DoseLogs');
    const existingLog = logs.find(function (l) {
      return String(l.Date) === dateStr &&
        String(l.ParentID) === parentId &&
        String(l.MedicineID) === medicineId &&
        String(l.Slot) === slot &&
        belongsToFamily_(l, auth.user);
    });

    const prevStatus = existingLog ? String(existingLog.Status).toUpperCase() : 'PENDING';
    const actionTime = newStatus === 'PENDING'
      ? ''
      : Utilities.formatDate(new Date(), tz, 'hh:mm a');

    // Auto-adjust stock atomically inside the lock
    let currentStock = Number(med.StockQty || 0);
    if (prevStatus !== 'TAKEN' && newStatus === 'TAKEN') {
      currentStock = Math.max(0, currentStock - 1);
      med.StockQty = currentStock;
      med.UpdatedAt = new Date().toISOString();
      updateObjectRow_('Medicines', med._rowIndex, med);
    } else if (prevStatus === 'TAKEN' && newStatus !== 'TAKEN') {
      currentStock = currentStock + 1;
      med.StockQty = currentStock;
      med.UpdatedAt = new Date().toISOString();
      updateObjectRow_('Medicines', med._rowIndex, med);
    }

    let savedLog = null;
    if (newStatus === 'PENDING' && existingLog) {
      getSheet_('DoseLogs').deleteRow(existingLog._rowIndex);
      savedLog = {
        LogID: '', Date: dateStr, ParentID: parentId, MedicineID: medicineId,
        MedicineName: med.MedicineName, Slot: slot, Status: 'PENDING',
        ActionTime: '', MarkedBy: '', Notes: ''
      };
    } else if (existingLog) {
      existingLog.Status = newStatus;
      existingLog.ActionTime = actionTime;
      existingLog.MarkedBy = auth.user.username;
      existingLog.Notes = notes;
      updateObjectRow_('DoseLogs', existingLog._rowIndex, existingLog);
      savedLog = stripRowIndex_(existingLog);
    } else if (newStatus !== 'PENDING') {
      savedLog = {
        LogID: generateId_('LOG'),
        Date: dateStr,
        ParentID: parentId,
        MedicineID: medicineId,
        MedicineName: med.MedicineName,
        Slot: slot,
        Status: newStatus,
        ActionTime: actionTime,
        MarkedBy: auth.user.username,
        Notes: notes,
        FamilyID: auth.user.familyId
      };
      appendObjectRow_('DoseLogs', savedLog);
    } else {
      savedLog = {
        LogID: '', Date: dateStr, ParentID: parentId, MedicineID: medicineId,
        MedicineName: med.MedicineName, Slot: slot, Status: 'PENDING',
        ActionTime: '', MarkedBy: '', Notes: ''
      };
    }

    writeAudit_(
      auth.user,
      'DOSE_' + newStatus,
      med.MedicineName + ' [' + slot + '] ' + prevStatus + ' -> ' + newStatus + ' (stock: ' + currentStock + ')'
    );

    return {
      success: true,
      doseLog: savedLog,
      medicine: computeMedicineMetrics_(med)
    };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * VITALS LOG & NEUTRAL CUSTOM-TARGET COMPARISON
 * ============================================================================ */

function evaluateCustomFlag_(parent, sys, dia, sugar, sugarType) {
  let hasAnyTarget = false;
  let aboveTarget = false;

  const sysNum = sys !== '' && sys !== null && sys !== undefined ? Number(sys) : NaN;
  const diaNum = dia !== '' && dia !== null && dia !== undefined ? Number(dia) : NaN;
  const sugNum = sugar !== '' && sugar !== null && sugar !== undefined ? Number(sugar) : NaN;

  const targetSys = Number(parent.BPTargetSysMax || 0);
  const targetDia = Number(parent.BPTargetDiaMax || 0);
  const targetFast = Number(parent.FastingSugarMax || 0);
  const targetPost = Number(parent.PostMealSugarMax || 0);

  if (!isNaN(sysNum) && targetSys > 0) {
    hasAnyTarget = true;
    if (sysNum > targetSys) aboveTarget = true;
  }
  if (!isNaN(diaNum) && targetDia > 0) {
    hasAnyTarget = true;
    if (diaNum > targetDia) aboveTarget = true;
  }
  if (!isNaN(sugNum)) {
    const type = String(sugarType || '').toLowerCase();
    if (type.indexOf('fast') !== -1 && targetFast > 0) {
      hasAnyTarget = true;
      if (sugNum > targetFast) aboveTarget = true;
    } else if (type.indexOf('post') !== -1 && targetPost > 0) {
      hasAnyTarget = true;
      if (sugNum > targetPost) aboveTarget = true;
    } else if (targetPost > 0) {
      hasAnyTarget = true;
      if (sugNum > targetPost) aboveTarget = true;
    }
  }

  if (!hasAnyTarget) return 'NO_TARGET';
  return aboveTarget ? 'ABOVE_TARGET' : 'WITHIN_TARGET';
}

function handleSaveVital_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN', 'PARENT', 'CO_CAREGIVER', 'ATTENDANT']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const d = payload.vital || {};
  const parentId = String(d.ParentID || '').trim();
  if (!canAccessParent(auth.user, parentId)) {
    return { success: false, error: 'Unauthorized or insufficient permissions' };
  }

  const parents = readTable_('Parents');
  const parent = parents.find(function (p) { return String(p.ParentID) === parentId && belongsToFamily_(p, auth.user); });
  if (!parent) return { success: false, error: 'Parent profile not found.' };

  const cleanPosNum = function (val) {
    if (val === '' || val === null || val === undefined) return '';
    const n = Number(val);
    return (!isNaN(n) && n > 0) ? n : '';
  };

  const sys = cleanPosNum(d.SystolicBP);
  const dia = cleanPosNum(d.DiastolicBP);
  const pulse = cleanPosNum(d.PulseBPM);
  const sugar = cleanPosNum(d.BloodSugar);
  const spo2 = cleanPosNum(d.SpO2);
  const temp = cleanPosNum(d.TempF);
  const weight = cleanPosNum(d.WeightKg);

  if (sys === '' && dia === '' && pulse === '' && sugar === '' && spo2 === '' && temp === '' && weight === '') {
    return { success: false, error: 'Please enter at least one reading value.' };
  }

  const sugarType = sugar !== '' ? String(d.SugarType || 'Fasting').trim() : '';
  const customFlag = evaluateCustomFlag_(parent, sys, dia, sugar, sugarType);
  const tz = getTimezone_();
  const dateStr = String(d.Date || formatDateYMD_(new Date(), tz)).trim();

  const record = {
    VitalID: generateId_('VIT'),
    Date: dateStr,
    Timestamp: new Date().toISOString(),
    ParentID: parentId,
    SystolicBP: sys,
    DiastolicBP: dia,
    PulseBPM: pulse,
    BloodSugar: sugar,
    SugarType: sugarType,
    SpO2: spo2,
    TempF: temp,
    WeightKg: weight,
    CustomFlag: customFlag,
    Notes: String(d.Notes || '').trim(),
    LoggedBy: auth.user.username,
    FamilyID: auth.user.familyId
  };

  appendObjectRow_('Vitals', record);
  writeAudit_(auth.user, 'VITAL_LOGGED', 'Logged vitals for ' + parent.RelationLabel + ' [' + customFlag + ']');
  return { success: true, vital: record };
}

function handleDeleteVital_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const vitalId = String(payload.vitalId || '').trim();
  const existing = readTable_('Vitals').find(function (v) {
    return String(v.VitalID) === vitalId && belongsToFamily_(v, auth.user);
  });
  if (!existing) return { success: false, error: 'Vital entry not found.' };
  getSheet_('Vitals').deleteRow(existing._rowIndex);
  writeAudit_(auth.user, 'VITAL_DELETED', 'Deleted vital entry ' + vitalId);
  return { success: true, vitalId: vitalId };
}

/* ============================================================================
 * PRIVATE LAB REPORTS VAULT (AUTHENTICATED GOOGLE DRIVE STORAGE)
 * ============================================================================ */

function handleUploadReport_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN', 'CO_CAREGIVER']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const meta = payload.report || {};
  const parentId = String(meta.ParentID || '').trim();
  const title = String(meta.Title || '').trim();
  const base64Data = String(payload.base64Data || '').trim();
  const mimeType = String(payload.mimeType || '').trim().toLowerCase();
  const rawName = String(payload.fileName || 'report').replace(/[^a-zA-Z0-9._-]/g, '_');

  if (!parentId || !title) {
    return { success: false, error: 'Parent and Report Title are required.' };
  }
  if (!canAccessParent(auth.user, parentId)) {
    return { success: false, error: 'Unauthorized or insufficient permissions' };
  }
  if (!base64Data) {
    return { success: false, error: 'Please select a PDF or image file to upload.' };
  }
  if (APP_CONSTANTS.ALLOWED_MIME_TYPES.indexOf(mimeType) === -1) {
    return { success: false, error: 'Unsupported file type. Allowed: PDF, JPG, PNG, WebP.' };
  }

  let decodedBytes;
  try {
    decodedBytes = Utilities.base64Decode(base64Data);
  } catch (e) {
    return { success: false, error: 'Invalid file encoding. Please re-select the file and try again.' };
  }
  if (!decodedBytes || decodedBytes.length === 0) {
    return { success: false, error: 'Uploaded file appears to be empty.' };
  }
  if (decodedBytes.length > APP_CONSTANTS.MAX_UPLOAD_BYTES) {
    return { success: false, error: 'File exceeds the ~4.5 MB limit. Please compress or resize before uploading.' };
  }

  const folder = ensurePrivateVaultFolder_();
  const safeName = formatDateYMD_(new Date()) + '_' + parentId + '_' + rawName;
  const blob = Utilities.newBlob(decodedBytes, mimeType, safeName);
  const driveFile = folder.createFile(blob); // Owner-private: NEVER set public sharing

  const tagsArr = Array.isArray(meta.tags)
    ? meta.tags
    : String(meta.Tags || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);

  const record = {
    ReportID: generateId_('REP'),
    Date: String(meta.Date || formatDateYMD_(new Date())).trim(),
    ParentID: parentId,
    Title: title,
    Category: String(meta.Category || 'Other').trim(),
    LabOrDoctorName: String(meta.LabOrDoctorName || '').trim(),
    SummaryNotes: String(meta.SummaryNotes || '').trim(),
    DriveFileID: driveFile.getId(),
    MimeType: mimeType,
    FileSizeKB: Math.max(1, Math.round(decodedBytes.length / 1024)),
    TagsJSON: JSON.stringify(tagsArr),
    UploadedBy: auth.user.username,
    CreatedAt: new Date().toISOString(),
    FamilyID: auth.user.familyId
  };

  appendObjectRow_('Reports', record);
  writeAudit_(auth.user, 'REPORT_UPLOADED', 'Uploaded private report: ' + title + ' (' + record.FileSizeKB + ' KB)');

  record.tags = tagsArr;
  return { success: true, report: record };
}

function handleGetReportFile_(payload) {
  // Explicitly block ATTENDANT server-side
  const auth = verifyAccess(payload.token, ['ADMIN', 'CO_CAREGIVER', 'PARENT']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const reportId = String(payload.reportId || '').trim();
  const report = readTable_('Reports').find(function (r) { return String(r.ReportID) === reportId; });
  if (!report || !belongsToFamily_(report, auth.user)) return { success: false, error: 'Report not found.' };
  if (!canAccessParent(auth.user, report.ParentID)) {
    return { success: false, error: 'Unauthorized or insufficient permissions' };
  }

  const cleanMeta = stripRowIndex_(report);
  cleanMeta.tags = safeParseJsonArray_(report.TagsJSON);

  if (String(report.DriveFileID) === 'DEMO_SAMPLE') {
    writeAudit_(auth.user, 'REPORT_PREVIEW_DEMO', 'Viewed demo report placeholder ' + reportId);
    return { success: true, isDemoSample: true, report: cleanMeta };
  }

  try {
    const file = DriveApp.getFileById(String(report.DriveFileID));
    const blob = file.getBlob();
    const base64Data = Utilities.base64Encode(blob.getBytes());
    writeAudit_(auth.user, 'REPORT_VIEWED', 'Accessed private file ' + report.Title + ' (' + reportId + ')');
    return {
      success: true,
      isDemoSample: false,
      report: cleanMeta,
      mimeType: blob.getContentType() || report.MimeType || 'application/octet-stream',
      fileName: file.getName(),
      base64Data: base64Data
    };
  } catch (err) {
    return {
      success: false,
      error: 'Unable to retrieve file from private Drive vault: ' + (err.message || err)
    };
  }
}

function handleDeleteReport_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const reportId = String(payload.reportId || '').trim();
  const rows = readTable_('Reports');
  const existing = rows.find(function (r) { return String(r.ReportID) === reportId && belongsToFamily_(r, auth.user); });
  if (!existing) return { success: false, error: 'Report not found.' };

  if (existing.DriveFileID && String(existing.DriveFileID) !== 'DEMO_SAMPLE') {
    try {
      DriveApp.getFileById(String(existing.DriveFileID)).setTrashed(true);
    } catch (e) { /* ignore Drive trash failure so sheet stays clean */ }
  }

  getSheet_('Reports').deleteRow(existing._rowIndex);
  writeAudit_(auth.user, 'REPORT_DELETED', 'Deleted report ' + existing.Title + ' (' + reportId + ')');
  return { success: true, reportId: reportId };
}

/* ============================================================================
 * DAILY ROUTINE & WELLNESS HABITS (WATER, WALK, MEALS, SLEEP & MOOD)
 * ============================================================================ */

function computeWalkStreak_(routines, parentId, tz) {
  const activeDates = {};
  routines.forEach(function (r) {
    if (String(r.ParentID) === String(parentId) && Number(r.WalkMinutes || 0) > 0) {
      activeDates[String(r.Date)] = true;
    }
  });
  let streak = 0;
  // Start from today; if not logged yet today, check yesterday so active streaks stay visible
  let offset = activeDates[formatDateYMD_(new Date(), tz)] ? 0 : -1;
  for (let i = 0; i < 30; i++) {
    const dStr = addDaysYMD_(offset - i, tz);
    if (activeDates[dStr]) streak++;
    else break;
  }
  return streak;
}

function handleSaveDailyRoutine_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN', 'PARENT', 'CO_CAREGIVER', 'ATTENDANT']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const parentId = String(payload.parentId || '').trim();
  if (!canAccessParent(auth.user, parentId)) {
    return { success: false, error: 'Unauthorized or insufficient permissions' };
  }

  const tz = getTimezone_();
  const rawDate = String(payload.date || '').trim();
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : formatDateYMD_(new Date(), tz);
  const patch = payload.routine || {};

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { success: false, error: 'System busy saving routine. Please retry.' };
  }

  try {
    const rows = readTable_('DailyRoutine');
    const existing = rows.find(function (r) {
      return String(r.Date) === dateStr && String(r.ParentID) === parentId && belongsToFamily_(r, auth.user);
    });

    let mealsObj = { breakfast: false, lunch: false, tea: false, dinner: false };
    if (existing && existing.MealsJSON) {
      try {
        mealsObj = Object.assign(mealsObj, JSON.parse(String(existing.MealsJSON)));
      } catch (e) { /* keep defaults */ }
    }
    if (patch.meals && typeof patch.meals === 'object') {
      ['breakfast', 'lunch', 'tea', 'dinner'].forEach(function (k) {
        if (patch.meals[k] !== undefined) mealsObj[k] = Boolean(patch.meals[k]);
      });
    }

    const clampNum = function (v, min, max, fallback) {
      if (v === undefined || v === null || v === '') return fallback;
      const n = Math.floor(Number(v));
      if (isNaN(n)) return fallback;
      return Math.min(max, Math.max(min, n));
    };

    const allowedSleep = ['', 'Good', 'Okay', 'Restless'];
    const allowedMood = ['', 'Good', 'Okay', 'Tired'];

    const record = {
      RoutineID: existing ? existing.RoutineID : generateId_('RTN'),
      Date: dateStr,
      ParentID: parentId,
      WaterGlasses: clampNum(patch.WaterGlasses, 0, 16, existing ? Number(existing.WaterGlasses || 0) : 0),
      WalkMinutes: clampNum(patch.WalkMinutes, 0, 300, existing ? Number(existing.WalkMinutes || 0) : 0),
      MealsJSON: JSON.stringify(mealsObj),
      SleepQuality: patch.SleepQuality !== undefined && allowedSleep.indexOf(String(patch.SleepQuality)) !== -1
        ? String(patch.SleepQuality)
        : (existing ? String(existing.SleepQuality || '') : ''),
      Mood: patch.Mood !== undefined && allowedMood.indexOf(String(patch.Mood)) !== -1
        ? String(patch.Mood)
        : (existing ? String(existing.Mood || '') : ''),
      UpdatedBy: auth.user.username,
      UpdatedAt: new Date().toISOString(),
      FamilyID: auth.user.familyId
    };

    if (existing) {
      updateObjectRow_('DailyRoutine', existing._rowIndex, record);
    } else {
      appendObjectRow_('DailyRoutine', record);
    }

    bumpSyncVersion_();

    const updatedRows = readTable_('DailyRoutine').filter(function (r) {
      return String(r.ParentID) === parentId && belongsToFamily_(r, auth.user) && String(r.Date) >= addDaysYMD_(-14, tz);
    });
    const streak = computeWalkStreak_(updatedRows, parentId, tz);

    record.meals = mealsObj;
    return { success: true, routine: record, walkStreakDays: streak };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * DOCTOR VISITS, SETTINGS, BACKUP & EMAIL DIGEST TRIGGER
 * ============================================================================ */

function handleSaveAppointment_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN', 'CO_CAREGIVER']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const d = payload.appointment || {};
  const parentId = String(d.ParentID || '').trim();
  const doctorName = String(d.DoctorName || '').trim();
  const dateStr = String(d.Date || '').trim();
  if (!parentId || !doctorName || !dateStr) {
    return { success: false, error: 'Parent, Date, and Doctor Name are required.' };
  }
  if (!canAccessParent(auth.user, parentId)) {
    return { success: false, error: 'Unauthorized or insufficient permissions' };
  }

  const nowIso = new Date().toISOString();
  const rows = readTable_('Appointments');
  const existing = d.ApptID
    ? rows.find(function (a) { return String(a.ApptID) === String(d.ApptID) && belongsToFamily_(a, auth.user); })
    : null;

  const record = {
    ApptID: existing ? existing.ApptID : generateId_('APT'),
    ParentID: parentId,
    Date: dateStr,
    Time: String(d.Time || '10:00').trim(),
    DoctorName: doctorName,
    Specialty: String(d.Specialty || '').trim(),
    ClinicHospital: String(d.ClinicHospital || '').trim(),
    Purpose: String(d.Purpose || '').trim(),
    QuestionsChecklist: String(d.QuestionsChecklist || '').trim(),
    PostVisitNotes: String(d.PostVisitNotes || '').trim(),
    Status: String(d.Status || 'UPCOMING').toUpperCase(),
    CreatedBy: existing ? existing.CreatedBy : auth.user.username,
    UpdatedAt: nowIso,
    FamilyID: auth.user.familyId
  };

  if (existing) {
    updateObjectRow_('Appointments', existing._rowIndex, record);
    writeAudit_(auth.user, 'APPT_UPDATED', 'Updated visit with ' + doctorName + ' on ' + dateStr);
  } else {
    appendObjectRow_('Appointments', record);
    writeAudit_(auth.user, 'APPT_CREATED', 'Scheduled visit with ' + doctorName + ' on ' + dateStr);
  }

  return { success: true, appointment: record };
}

function handleDeleteAppointment_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const apptId = String(payload.apptId || '').trim();
  const existing = readTable_('Appointments').find(function (a) {
    return String(a.ApptID) === apptId && belongsToFamily_(a, auth.user);
  });
  if (!existing) return { success: false, error: 'Appointment not found.' };
  getSheet_('Appointments').deleteRow(existing._rowIndex);
  writeAudit_(auth.user, 'APPT_DELETED', 'Deleted appointment ' + apptId);
  return { success: true, apptId: apptId };
}

function handleUpdateSettings_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const allowedKeys = [
    'family_name', 'emergency_primary_name', 'emergency_primary_phone',
    'local_pharmacy_name', 'local_pharmacy_whatsapp', 'default_refill_alert_days',
    'missed_dose_grace_mins', 'timezone', 'caregiver_timezone',
    'enable_email_digest', 'digest_email',
    'enable_morning_pulse', 'morning_pulse_hour', 'morning_pulse_email',
    'enable_missed_dose_alerts', 'missed_dose_alert_email'
  ];
  const incoming = payload.settings || {};
  allowedKeys.forEach(function (key) {
    if (incoming[key] !== undefined) {
      setSetting_(key, String(incoming[key]));
    }
  });
  writeAudit_(auth.user, 'SETTINGS_UPDATED', 'Updated family hub settings');
  return { success: true, message: 'Settings saved successfully.' };
}

function handleExportBackupJson_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const famFilter = function (r) { return belongsToFamily_(r, auth.user); };
  const snapshot = {
    exportedAt: new Date().toISOString(),
    exportedBy: auth.user.username,
    familyId: auth.user.familyId,
    app: 'CareBridge Family Health Hub',
    family: getFamilyInfo_(auth.user.familyId),
    parents: readTable_('Parents').filter(famFilter).map(stripRowIndex_),
    medicines: readTable_('Medicines').filter(famFilter).map(stripRowIndex_),
    doseLogs: readTable_('DoseLogs').filter(famFilter).map(stripRowIndex_),
    dailyRoutines: readTable_('DailyRoutine').filter(famFilter).map(stripRowIndex_),
    vitals: readTable_('Vitals').filter(famFilter).map(stripRowIndex_),
    reports: readTable_('Reports').filter(famFilter).map(stripRowIndex_),
    appointments: readTable_('Appointments').filter(famFilter).map(stripRowIndex_),
    users: readTable_('Users').filter(famFilter).map(function (u) {
      const c = stripRowIndex_(u);
      delete c.PinHash;
      return c;
    }),
    auditLogs: readTable_('AuditLogs').filter(famFilter).slice(-200).map(stripRowIndex_)
  };

  writeAudit_(auth.user, 'BACKUP_EXPORTED', 'Downloaded family JSON snapshot');
  return { success: true, backup: snapshot };
}

function handleManageDigestTrigger_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const enable = Boolean(payload.enable);
  const email = String(payload.email || '').trim();

  // Remove any existing digest triggers first
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === 'sendDailyCareDigest') {
      ScriptApp.deleteTrigger(t);
    }
  });

  if (enable) {
    if (!email || email.indexOf('@') === -1) {
      return { success: false, error: 'Please provide a valid email address for the daily digest.' };
    }
    setSetting_('enable_email_digest', 'true');
    setSetting_('digest_email', email);
    ScriptApp.newTrigger('sendDailyCareDigest')
      .timeBased()
      .everyDays(1)
      .atHour(20) // 8 PM local script time
      .create();
    writeAudit_(auth.user, 'DIGEST_TRIGGER_ON', 'Enabled daily email digest to ' + email);
    return { success: true, enabled: true, message: 'Daily evening digest enabled for ' + email };
  } else {
    setSetting_('enable_email_digest', 'false');
    writeAudit_(auth.user, 'DIGEST_TRIGGER_OFF', 'Disabled daily email digest');
    return { success: true, enabled: false, message: 'Daily email digest disabled.' };
  }
}

function handleManageMorningPulseTrigger_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const enable = Boolean(payload.enable);
  const email = String(payload.email || '').trim();
  const hour = Math.min(13, Math.max(6, Math.floor(Number(payload.hour || 10))));

  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === 'checkMorningPulse') {
      ScriptApp.deleteTrigger(t);
    }
  });

  setSetting_('morning_pulse_hour', String(hour));

  if (enable) {
    if (!email || email.indexOf('@') === -1) {
      return { success: false, error: 'Please enter a valid family alert email address.' };
    }
    setSetting_('enable_morning_pulse', 'true');
    setSetting_('morning_pulse_email', email);
    ScriptApp.newTrigger('checkMorningPulse')
      .timeBased()
      .everyDays(1)
      .atHour(hour)
      .create();
    writeAudit_(auth.user, 'MORNING_PULSE_ON', 'Enabled Morning Pulse check at ' + hour + ':00 -> ' + email);
    return { success: true, enabled: true, hour: hour, message: 'Morning Pulse alert scheduled daily at ' + hour + ':00.' };
  } else {
    setSetting_('enable_morning_pulse', 'false');
    writeAudit_(auth.user, 'MORNING_PULSE_OFF', 'Disabled Morning Pulse alert');
    return { success: true, enabled: false, message: 'Morning Pulse auto-alert disabled.' };
  }
}

function handleManageMissedDoseTrigger_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const enable = Boolean(payload.enable);
  const rawEmail = String(payload.email || '').trim();
  const validEmails = rawEmail
    .split(',')
    .map(function (e) { return e.trim(); })
    .filter(function (e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); });

  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    if (t.getHandlerFunction() === 'checkMissedDoseAlerts') {
      ScriptApp.deleteTrigger(t);
    }
  });

  if (enable) {
    if (validEmails.length === 0) {
      return { success: false, error: 'Please enter at least one valid email address (Admin / Co-Caregiver).' };
    }
    const cleanEmails = validEmails.join(', ');
    setSetting_('enable_missed_dose_alerts', 'true');
    setSetting_('missed_dose_alert_email', cleanEmails);
    ScriptApp.newTrigger('checkMissedDoseAlerts')
      .timeBased()
      .everyMinutes(30)
      .create();
    bumpSyncVersion_();
    writeAudit_(auth.user, 'MISSED_DOSE_TRIGGER_ON', 'Enabled auto missed-dose alerts (30m check) -> ' + cleanEmails);
    return {
      success: true,
      enabled: true,
      email: cleanEmails,
      message: 'Auto Missed-Dose Follow-Up enabled (checks every 30 mins) for ' + cleanEmails
    };
  } else {
    setSetting_('enable_missed_dose_alerts', 'false');
    bumpSyncVersion_();
    writeAudit_(auth.user, 'MISSED_DOSE_TRIGGER_OFF', 'Disabled auto missed-dose follow-up alerts');
    return { success: true, enabled: false, message: 'Auto Missed-Dose Follow-Up disabled.' };
  }
}

function handleRunMissedDoseCheckNow_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const res = runMissedDoseCheckForFamily_(auth.user.familyId, true);
  bumpSyncVersion_();
  return res;
}

function runMissedDoseCheckForFamily_(familyId, forceSend) {
  const fid = String(familyId || APP_CONSTANTS.DEFAULT_FAMILY_ID).trim() || APP_CONSTANTS.DEFAULT_FAMILY_ID;
  setActiveFamily_(fid);

  const settings = getSettingsMap_();
  if (!forceSend && settings.enable_missed_dose_alerts !== 'true') {
    return { success: true, sent: false, reason: 'disabled' };
  }

  // Collect recipient emails from setting + active ADMIN/CO_CAREGIVER if setting is blank
  let recipients = String(settings.missed_dose_alert_email || '')
    .split(',')
    .map(function (e) { return e.trim(); })
    .filter(function (e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); });

  if (recipients.length === 0) {
    const famUsers = readTable_('Users').filter(function (u) {
      return belongsToFamily_(u, { familyId: fid }) &&
        String(u.Status || '').toUpperCase() === 'ACTIVE' &&
        ['ADMIN', 'CO_CAREGIVER'].indexOf(String(u.Role || '').toUpperCase()) !== -1 &&
        u.Email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(u.Email).trim());
    });
    recipients = famUsers.map(function (u) { return String(u.Email).trim(); });
  }

  if (recipients.length === 0) {
    return { success: false, sent: false, error: 'No valid Admin or Co-Caregiver email configured for missed-dose alerts.' };
  }

  const tz = settings.timezone || 'Asia/Kolkata';
  const graceMins = Number(settings.missed_dose_grace_mins || 90);
  const todayStr = formatDateYMD_(new Date(), tz);

  // Scope strictly to active PARENT profiles in this family
  const famUsersAll = readTable_('Users').filter(function (u) { return belongsToFamily_(u, { familyId: fid }); });
  const userByName = {};
  famUsersAll.forEach(function (u) {
    const nm = String(u.FullName || '').trim().toLowerCase();
    if (nm) userByName[nm] = u;
  });

  const parentMap = {};
  readTable_('Parents')
    .filter(function (p) {
      return String(p.Status || 'ACTIVE').toUpperCase() !== 'INACTIVE' && belongsToFamily_(p, { familyId: fid });
    })
    .forEach(function (p) {
      const matchedUser = userByName[String(p.FullName || '').trim().toLowerCase()];
      const inferredRole = matchedUser
        ? String(matchedUser.Role || 'PARENT').toUpperCase()
        : (/attendant|nurse/i.test(String(p.ConditionsNote || '') + ' ' + String(p.FullName || ''))
          ? 'ATTENDANT'
          : (/co[- ]?caregiver|sibling/i.test(String(p.ConditionsNote || '') + ' ' + String(p.FullName || ''))
            ? 'CO_CAREGIVER'
            : 'PARENT'));
      if (inferredRole === 'PARENT') {
        parentMap[p.ParentID] = resolveMemberRelationLabel_(p.FullName, 'PARENT', p.RelationLabel) + ' (' + p.FullName + ')';
      }
    });

  const meds = readTable_('Medicines')
    .filter(function (m) {
      return String(m.Status || 'ACTIVE').toUpperCase() === 'ACTIVE' && !!parentMap[m.ParentID];
    })
    .map(computeMedicineMetrics_);

  const todayLogs = readTable_('DoseLogs').filter(function (l) {
    return String(l.Date) === todayStr && !!parentMap[l.ParentID];
  });
  const loggedMap = {};
  todayLogs.forEach(function (l) {
    loggedMap[l.ParentID + '|' + l.MedicineID + '|' + l.Slot] = String(l.Status || '').toUpperCase();
  });

  // Load daily deduplication map so same slot isn't emailed twice on the same day
  const propStore = PropertiesService.getScriptProperties();
  const dedupKey = 'CB_MISSED_SENT_' + fid.replace(/[^a-zA-Z0-9_-]/g, '');
  let sentState = { date: todayStr, keys: [] };
  try {
    const raw = propStore.getProperty(dedupKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.date === todayStr && Array.isArray(parsed.keys)) {
        sentState = parsed;
      }
    }
  } catch (e) { /* reset cleanly */ }

  const overdueItems = [];
  const newlySentKeys = [];

  meds.forEach(function (m) {
    const slots = m.slots.length ? m.slots : ['Morning'];
    slots.forEach(function (slot) {
      if (!getSlotPastGrace_(slot, graceMins, tz)) return;
      const itemKey = m.ParentID + '|' + m.MedicineID + '|' + slot;
      const status = loggedMap[itemKey] || 'PENDING';
      if (status !== 'PENDING') return;
      if (!forceSend && sentState.keys.indexOf(itemKey) !== -1) return;
      overdueItems.push({
        key: itemKey,
        slot: slot,
        parent: parentMap[m.ParentID],
        name: m.MedicineName,
        dosage: m.DosageLabel,
        timing: m.MealTiming
      });
      newlySentKeys.push(itemKey);
    });
  });

  if (overdueItems.length === 0) {
    return {
      success: true,
      sent: false,
      overdueCount: 0,
      message: forceSend
        ? 'No overdue pending doses right now (all past-grace doses are already logged).'
        : 'No new overdue doses to alert.'
    };
  }

  overdueItems.sort(function (a, b) {
    return APP_CONSTANTS.SLOT_ORDER.indexOf(a.slot) - APP_CONSTANTS.SLOT_ORDER.indexOf(b.slot);
  });

  const famName = settings.family_name || 'CareBridge Family Health Hub';
  const lines = overdueItems.map(function (it) {
    return '- [' + it.slot + '] ' + it.parent + ': ' + it.name + ' (' + it.dosage + ', ' + it.timing + ')';
  });

  const phoneDigits = String(settings.emergency_primary_phone || '').replace(/[^0-9]/g, '');
  const waText = encodeURIComponent(
    'Gentle CareBridge reminder (' + todayStr + '): ' +
    overdueItems.length + ' scheduled medicine(s) are still pending: ' +
    overdueItems.slice(0, 4).map(function (i) { return i.name + ' (' + i.slot + ')'; }).join(', ') +
    '. Please mark them taken when done.'
  );
  const waLink = phoneDigits ? ('https://wa.me/' + phoneDigits + '?text=' + waText) : '';

  const bodyLines = [
    famName + ' — Missed-Dose Follow-Up (' + todayStr + ')',
    '====================================================',
    '',
    'The following scheduled dose(s) are still PENDING past the ' + graceMins + '-minute grace window:',
    '',
    lines.join('\n'),
    '',
    waLink ? ('1-Tap WhatsApp Reminder: ' + waLink) : '',
    '',
    'Please check in gently or open CareBridge to mark them Taken / Skipped.',
    '',
    'Note: CareBridge is a personal organizer and reminder tool only — not a medical emergency service.'
  ].filter(function (l) { return l !== null; });

  MailApp.sendEmail({
    to: recipients.join(', '),
    subject: 'CareBridge Follow-Up: ' + overdueItems.length + ' Pending Dose(s) Past Grace Window (' + todayStr + ')',
    body: bodyLines.join('\n')
  });

  // Save sent keys for today so we don't spam duplicates on subsequent 30-min runs
  const mergedKeys = sentState.keys.slice();
  newlySentKeys.forEach(function (k) {
    if (mergedKeys.indexOf(k) === -1) mergedKeys.push(k);
  });
  try {
    propStore.setProperty(dedupKey, JSON.stringify({ date: todayStr, keys: mergedKeys }));
  } catch (e) { /* non-fatal */ }

  const sentAt = new Date().toISOString();
  setSetting_('missed_dose_last_sent', sentAt + ' (' + overdueItems.length + ' item(s))');
  writeAudit_({ username: 'system', role: 'SYSTEM', familyId: fid }, 'MISSED_DOSE_ALERT',
    'Sent follow-up alert for ' + overdueItems.length + ' overdue dose(s) to ' + recipients.join(', '));

  return {
    success: true,
    sent: true,
    overdueCount: overdueItems.length,
    recipients: recipients.join(', '),
    message: 'Missed-dose follow-up email sent for ' + overdueItems.length + ' overdue dose(s) to ' + recipients.join(', ')
  };
}

function handleGetPublicHealthFeed_(payload) {
  const auth = verifyAccess(payload.token, ['ADMIN', 'CO_CAREGIVER']);
  if (!auth.authorized) return { success: false, expired: auth.expired, error: auth.error };

  const cache = CacheService.getScriptCache();
  const cacheKey = 'CB_WHO_FEED_V1';
  try {
    const cached = cache.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch (e) { /* fall through */ }

  const fallbackLinks = [
    {
      title: 'WHO Seasonal Influenza Fact Sheet',
      link: 'https://www.who.int/news-room/fact-sheets/detail/influenza-(seasonal)',
      pubDate: '',
      source: 'WHO Official'
    },
    {
      title: 'WHO Disease Outbreak News (DONs)',
      link: 'https://www.who.int/emergencies/disease-outbreak-news',
      pubDate: '',
      source: 'WHO Official'
    },
    {
      title: 'WHO India Public Health Updates',
      link: 'https://www.who.int/india',
      pubDate: '',
      source: 'WHO Official'
    }
  ];

  let items = [];
  let fetchedLive = false;
  try {
    const resp = UrlFetchApp.fetch('https://www.who.int/rss-feeds/news-english.xml', {
      muteHttpExceptions: true,
      followRedirects: true
    });
    if (resp.getResponseCode() === 200) {
      const xml = XmlService.parse(resp.getContentText());
      const root = xml.getRootElement();
      const channel = root.getChild('channel');
      if (channel) {
        const entries = channel.getChildren('item').slice(0, 4);
        items = entries.map(function (it) {
          return {
            title: String(it.getChildText('title') || '').trim(),
            link: String(it.getChildText('link') || '').trim(),
            pubDate: String(it.getChildText('pubDate') || '').trim().slice(0, 16),
            source: 'WHO News Feed'
          };
        }).filter(function (x) { return x.title && /^https?:\/\//i.test(x.link); });
        fetchedLive = items.length > 0;
      }
    }
  } catch (err) { /* graceful fallback below */ }

  const result = {
    success: true,
    live: fetchedLive,
    updatedAt: new Date().toISOString(),
    items: items.length ? items : fallbackLinks
  };
  try {
    cache.put(cacheKey, JSON.stringify(result), 21600); // 6 hours
  } catch (e) { /* non-fatal */ }
  return result;
}

/**
 * Time-driven trigger target (runs every 30 minutes): checks ALL active families
 * that enabled Auto Missed-Dose Follow-Up.
 */
function checkMissedDoseAlerts() {
  ensureFamiliesReady_();
  const families = readTable_('Families').filter(function (f) {
    return String(f.Status || 'ACTIVE').toUpperCase() === 'ACTIVE';
  });
  const list = families.length > 0 ? families : [{ FamilyID: APP_CONSTANTS.DEFAULT_FAMILY_ID }];
  list.forEach(function (f) {
    try {
      runMissedDoseCheckForFamily_(f.FamilyID, false);
    } catch (e) { /* isolate per-family errors */ }
  });
}

/**
 * Time-driven trigger target: checks if Mom/Dad checked in or logged a Morning dose today.
 * Sends a gentle email nudge only when no morning activity is recorded.
 */
function checkMorningPulse() {
  const settings = getSettingsMap_();
  if (settings.enable_morning_pulse !== 'true' || !settings.morning_pulse_email) return;

  const tz = settings.timezone || 'Asia/Kolkata';
  const todayStr = formatDateYMD_(new Date(), tz);
  const parents = readTable_('Parents').filter(function (p) { return p.Status !== 'INACTIVE'; });
  const todayLogs = readTable_('DoseLogs').filter(function (l) {
    return String(l.Date) === todayStr && String(l.Slot) === 'Morning' && String(l.Status).toUpperCase() === 'TAKEN';
  });

  const silentParents = parents.filter(function (p) {
    const checkedInToday = p.LastCheckInAt && formatDateYMD_(new Date(p.LastCheckInAt), tz) === todayStr;
    const tookMorningDose = todayLogs.some(function (l) { return String(l.ParentID) === String(p.ParentID); });
    return !checkedInToday && !tookMorningDose;
  });

  if (silentParents.length === 0) return;

  const lines = silentParents.map(function (p) {
    return '- ' + p.RelationLabel + ' (' + p.FullName + ') — no check-in or morning dose logged yet today.';
  });

  MailApp.sendEmail({
    to: settings.morning_pulse_email,
    subject: 'CareBridge Morning Pulse Nudge — ' + silentParents.map(function (p) { return p.RelationLabel; }).join(', '),
    body: [
      'Gentle Morning Check-In Reminder (' + todayStr + ')',
      '====================================================',
      '',
      'No "I\'m Okay Today" check-in or Morning dose has been logged yet for:',
      lines.join('\n'),
      '',
      'Consider giving them a quick call or gentle WhatsApp check-in.',
      'Primary Contact: ' + (settings.emergency_primary_name || '') + ' (' + (settings.emergency_primary_phone || '') + ')',
      '',
      'Note: Personal reminder tool only — not a medical emergency service.'
    ].join('\n')
  });

  writeAudit_({ username: 'system', role: 'SYSTEM' }, 'MORNING_PULSE_ALERT', 'Sent gentle nudge for: ' + silentParents.map(function (p) { return p.ParentID; }).join(','));
}

/**
 * Time-driven trigger target: sends a concise evening organizer summary.
 */
function sendDailyCareDigest() {
  const settings = getSettingsMap_();
  if (settings.enable_email_digest !== 'true' || !settings.digest_email) return;

  const tz = settings.timezone || 'Asia/Kolkata';
  const todayStr = formatDateYMD_(new Date(), tz);
  const plus3Str = addDaysYMD_(3, tz);

  const parents = readTable_('Parents');
  const parentMap = {};
  parents.forEach(function (p) { parentMap[p.ParentID] = p.RelationLabel + ' (' + p.FullName + ')'; });

  const meds = readTable_('Medicines')
    .filter(function (m) { return String(m.Status || 'ACTIVE').toUpperCase() === 'ACTIVE'; })
    .map(computeMedicineMetrics_);

  const todayLogs = readTable_('DoseLogs').filter(function (l) { return String(l.Date) === todayStr; });
  const loggedMap = {};
  todayLogs.forEach(function (l) {
    loggedMap[l.ParentID + '|' + l.MedicineID + '|' + l.Slot] = l.Status;
  });

  const pendingLines = [];
  meds.forEach(function (m) {
    const slots = m.slots.length ? m.slots : ['Morning'];
    slots.forEach(function (slot) {
      const status = loggedMap[m.ParentID + '|' + m.MedicineID + '|' + slot] || 'PENDING';
      if (status === 'PENDING') {
        pendingLines.push('- [' + slot + '] ' + (parentMap[m.ParentID] || m.ParentID) + ': ' + m.MedicineName + ' (' + m.DosageLabel + ')');
      }
    });
  });

  const refillLines = meds
    .filter(function (m) { return m.refillStatus === 'OUT_OF_STOCK' || m.refillStatus === 'REFILL_SOON'; })
    .map(function (m) {
      return '- ' + m.MedicineName + ' (' + (parentMap[m.ParentID] || m.ParentID) + '): ' +
        m.StockQty + ' ' + m.StockUnit + ' left (~' + m.daysRemaining + ' day(s))';
    });

  const upcomingAppts = readTable_('Appointments')
    .filter(function (a) {
      return a.Status === 'UPCOMING' && String(a.Date) >= todayStr && String(a.Date) <= plus3Str;
    })
    .map(function (a) {
      return '- ' + a.Date + ' ' + a.Time + ': ' + (parentMap[a.ParentID] || a.ParentID) +
        ' with ' + a.DoctorName + ' (' + a.ClinicHospital + ')';
    });

  const body = [
    (settings.family_name || 'CareBridge Family Health Hub') + ' — Daily Summary (' + todayStr + ')',
    '====================================================',
    '',
    '1. Unlogged / Pending Medicines Today (' + pendingLines.length + '):',
    pendingLines.length ? pendingLines.join('\n') : 'All scheduled doses have been logged today.',
    '',
    '2. Low-Stock / Refill Reminders (' + refillLines.length + '):',
    refillLines.length ? refillLines.join('\n') : 'All tracked medicines are sufficiently stocked.',
    '',
    '3. Upcoming Doctor Visits (Next 3 Days — ' + upcomingAppts.length + '):',
    upcomingAppts.length ? upcomingAppts.join('\n') : 'No visits scheduled in the next 3 days.',
    '',
    '----------------------------------------------------',
    'Note: CareBridge is a personal organizer and reminder tool only — not a substitute for professional medical advice.'
  ].join('\n');

  MailApp.sendEmail({
    to: settings.digest_email,
    subject: 'CareBridge Daily Summary — ' + todayStr + (refillLines.length ? ' (' + refillLines.length + ' refill alert)' : ''),
    body: body
  });
}
