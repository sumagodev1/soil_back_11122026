/**
 * Configurable settings of the Admin Panel (SCT Super Admin Panel §4.2). Defaults come from the PRDs;
 * ones marked `assumed` were not given there and need SCT confirmation. Only changed values are stored.
 */
export type SettingType = 'int' | 'bool' | 'time' | 'text' | 'enum';

export interface SettingDef {
  key: string;
  group: string;
  label: string;
  type: SettingType;
  default: number | boolean | string;
  min?: number;
  max?: number;
  unit?: string;
  options?: { value: string; label: string }[];
  /** Max length for text. */
  maxLength?: number;
  hint?: string;
  /** Default not given in the PRDs. */
  assumed?: boolean;
  /**
   * Kept out of the generic Settings list and PUT /settings/:key (422): the value is managed by its own screen,
   * named in `managedIn`, so it is never edited from two places.
   */
  hidden?: boolean;
  managedIn?: string;
}

const int = (
  key: string,
  group: string,
  label: string,
  def: number,
  min: number,
  max: number,
  unit?: string,
  extra: Partial<SettingDef> = {},
): SettingDef => ({
  key,
  group,
  label,
  type: 'int',
  default: def,
  min,
  max,
  ...(unit ? { unit } : {}),
  ...extra,
});
const bool = (key: string, group: string, label: string, def: boolean, extra: Partial<SettingDef> = {}): SettingDef => ({
  key,
  group,
  label,
  type: 'bool',
  default: def,
  ...extra,
});
const time = (key: string, group: string, label: string, def: string, extra: Partial<SettingDef> = {}): SettingDef => ({
  key,
  group,
  label,
  type: 'time',
  default: def,
  hint: 'IST, 24-hour HH:MM',
  ...extra,
});
const text = (key: string, group: string, label: string, def = '', maxLength = 200, extra: Partial<SettingDef> = {}): SettingDef => ({
  key,
  group,
  label,
  type: 'text',
  default: def,
  maxLength,
  ...extra,
});

const appVersions = (app: string, label: string): SettingDef[] => [
  text(`app.${app}.minVersion`, 'App', `${label} app: minimum version`, '', 20, { hint: 'e.g. 1.2.0. Older apps must update.' }),
  text(`app.${app}.latestVersion`, 'App', `${label} app: latest version`, '', 20),
  bool(`app.${app}.forceUpdate`, 'App', `${label} app: force update`, false),
  // Farmer App API C1 (app-config storeUrl): empty → null until SCT gives the store links.
  text(`app.${app}.androidStoreUrl`, 'App', `${label} app: Play Store URL`, '', 300, { assumed: true }),
  text(`app.${app}.iosStoreUrl`, 'App', `${label} app: App Store URL`, '', 300, { assumed: true }),
];

export const SETTINGS: SettingDef[] = [
  // OTP
  int('otp.length', 'OTP', 'OTP length', 6, 4, 8, 'digits'),
  int('otp.validityMinutes', 'OTP', 'OTP validity', 5, 1, 30, 'minutes'),
  int('otp.maxWrongAttempts', 'OTP', 'Max wrong attempts', 5, 1, 10),
  int('otp.blockMinutes', 'OTP', 'Block time after too many attempts', 15, 1, 1440, 'minutes'),
  int('otp.resendWaitSeconds', 'OTP', 'Wait before resend', 30, 10, 600, 'seconds'),
  int('otp.maxResends', 'OTP', 'Max resends per window', 3, 1, 10),
  int('otp.resendWindowMinutes', 'OTP', 'Resend window', 30, 5, 1440, 'minutes'),
  // App
  ...appVersions('farmer', 'Farmer'),
  ...appVersions('distributor', 'Distributor'),
  ...appVersions('officer', 'Officer'),
  text('app.extraCountryCodes', 'App', 'Extra country codes', '', 100, {
    hint: 'Comma-separated, e.g. +977. India (+91) is always allowed.',
  }),
  // Uploads
  int('uploads.photoMaxMb', 'Uploads', 'Photo max size', 5, 1, 50, 'MB'),
  int('uploads.documentMaxMb', 'Uploads', 'Document max size', 10, 1, 50, 'MB'),
  int('uploads.videoMaxMb', 'Uploads', 'Content video max size', 50, 5, 50, 'MB', {
    hint: 'Up to 50 MB with local storage; larger videos need cloud storage',
  }),
  int('uploads.licenseDocMaxMb', 'Uploads', 'License document max size', 10, 1, 50, 'MB'),
  // Farmer education
  int('eduFarmer.videoCompletionPercent', 'Farmer education', 'Video counts as watched at', 95, 50, 100, '%'),
  bool('eduFarmer.disableForwardSeek', 'Farmer education', 'Disable forward seek in mandatory videos', true, { assumed: true }),
  int('eduFarmer.articleMinReadSeconds', 'Farmer education', 'Article minimum reading time', 30, 0, 600, 'seconds', { hint: '0 = off' }),
  int('eduFarmer.reminderDays', 'Farmer education', 'Reminder every', 2, 1, 30, 'days', { assumed: true }),
  time('eduFarmer.reminderTime', 'Farmer education', 'Pending-content reminder time', '10:00', { assumed: true }),
  // Distributor learning
  int('eduDistributor.completionPercent', 'Distributor learning', 'Video counts as watched at', 95, 50, 100, '%'),
  int('eduDistributor.readingWpm', 'Distributor learning', 'Reading speed', 200, 50, 600, 'words / minute'),
  int('eduDistributor.reminderDays', 'Distributor learning', 'Reminder every', 2, 1, 30, 'days'),
  // Crop schedule
  time('schedule.reminderTime', 'Crop schedule', 'Daily reminder time', '07:00'),
  bool('schedule.allowEarlyCompletion', 'Crop schedule', 'Allow early completion', false),
  bool('schedule.allowLateSubmission', 'Crop schedule', 'Allow late submission', false),
  bool('schedule.showOfficerPhone', 'Crop schedule', 'Show Officer phone on activity details', true, { assumed: true }),
  // Farmer registration and farms
  int('farmer.minAge', 'Farmer registration', 'Minimum age', 18, 10, 100, 'years'),
  text('farmer.defaultStateId', 'Farmer registration', 'Default State (location id)', '', 36, { hint: 'Leave empty for none.' }),
  int('farmer.newBadgeDays', 'Farmer registration', 'Show "New" badge for', 7, 0, 90, 'days'),
  int('farms.maxPerFarmer', 'Farmer registration', 'Max farms per farmer (0 = no limit)', 0, 0, 100),
  // Farmer App API (F1.1 / F2.1 officer contact, F2.19 / F2.20 account deletion)
  bool('farmer.showOfficerContact', 'Farmer registration', "Show the Officer's contact number to farmers", false, {
    assumed: true,
    hint: 'Farmer App F1.1 / F2.1 officialContact (§30 G6)',
  }),
  bool('farmer.accountDeletionEnabled', 'Farmer registration', 'Farmers can delete their account in the app', false, {
    assumed: true,
    hint: 'F51 Delete Account; turn on only after SCT approves the deletion process',
  }),
  bool('farmer.selfMobileChange', 'Farmer registration', 'Farmers can change their own mobile number', false, {
    hint: 'Farmer App F2.8 / F2.9; off = only an Admin changes it (Farmers → Edit)',
  }),
  int('farmer.deletionGraceDays', 'Farmer registration', 'Anonymise deleted farmer accounts after', 30, 0, 365, 'days', {
    assumed: true,
    hint: '0 = at the next daily run',
  }),
  // Product calculator (Farmer App F7.5; also C1 settings.calculatorMaxQty)
  int('calculator.maxQty', 'Product calculator', 'Calculator: maximum quantity per row', 9999, 1, 99999, 'units'),
  // Weather
  int('weather.cacheMinutes', 'Weather', 'Cache weather for', 30, 5, 1440, 'minutes'),
  int('weather.refreshThresholdMinutes', 'Weather', 'Refresh threshold', 10, 1, 120, 'minutes'),
  bool('weather.alertsEnabled', 'Weather', 'Weather alerts', true, { assumed: true }),
  // Meetings
  int('meetingsFarmer.joinWindowMinutes', 'Meetings: Farmer', 'Join opens before start', 15, 0, 120, 'minutes'),
  time('meetingsFarmer.dayOfReminderTime', 'Meetings: Farmer', 'Day-of reminder time', '08:00'),
  int('meetingsFarmer.beforeStartReminderMinutes', 'Meetings: Farmer', 'Reminder before start', 60, 5, 1440, 'minutes'),
  int('meetingsFarmer.pastListDays', 'Meetings: Farmer', 'Show past meetings for', 30, 1, 365, 'days'),
  int('meetingsDistributor.joinWindowMinutes', 'Meetings: Distributor', 'Join opens before start', 10, 0, 120, 'minutes'),
  time('meetingsDistributor.dayOfReminderTime', 'Meetings: Distributor', 'Day-of reminder time', '08:00'),
  int('meetingsDistributor.beforeStartReminderMinutes', 'Meetings: Distributor', 'Reminder before start', 15, 5, 1440, 'minutes'),
  int('zoom.maxDurationMinutes', 'Zoom plan', 'Max meeting duration', 40, 5, 1440, 'minutes'),
  int('zoom.maxParticipants', 'Zoom plan', 'Max participants', 100, 2, 1000),
  bool('zoom.allowOverlap', 'Zoom plan', 'Allow overlapping meetings', false),
  // Visits
  int('visits.farmerMaxDaysAhead', 'Visits', 'Farmer visit: book up to', 30, 1, 365, 'days ahead'),
  int('visits.notCompletedGraceDays', 'Visits', '"Not Completed" after', 3, 0, 30, 'days'),
  int('visits.gpsAccuracyMeters', 'Visits', 'Required GPS accuracy', 50, 5, 1000, 'metres'),
  int('visits.locationMismatchMeters', 'Visits', 'Location Mismatch distance', 500, 50, 10000, 'metres'),
  // Support
  int('support.openTicketLimit', 'Support', 'Open tickets per farmer', 5, 1, 50),
  int('support.autoCloseDays', 'Support', 'Auto-close resolved tickets after', 7, 1, 90, 'days'),
  int('support.reopenDays', 'Support', 'Reopen allowed within', 7, 0, 90, 'days'),
  int('support.repeatedLookbackDays', 'Support', 'Repeated complaint look-back', 0, 0, 3650, 'days', { hint: '0 = no limit' }),
  bool('support.voiceNotes', 'Support', 'Voice notes in tickets', false, { assumed: true }),
  int('support.voiceMaxSeconds', 'Support', 'Voice note max length', 120, 10, 600, 'seconds', {
    hint: 'The Farmer app stops recording at this length (the server cannot measure audio length)',
  }),
  text('support.helplineNumber', 'Support', 'Helpline number (Farmer app Help)', '', 20, { assumed: true }),
  text('support.helplineHours', 'Support', 'Helpline hours (Farmer app Help)', '', 100, {
    assumed: true,
    hint: 'e.g. Mon–Sat, 9:00–18:00',
  }),
  // Birthday
  time('birthday.farmerSendTime', 'Birthday', 'Farmer wishes sent at', '08:00'),
  time('birthday.distributorSendTime', 'Birthday', 'Distributor wishes sent at', '09:00'),
  // Notifications
  int('notifications.retentionDays', 'Notifications', 'Keep notifications for', 90, 7, 3650, 'days'),
  int('notifications.farmerMaxAttachments', 'Notifications', 'Farmer notification: max attachments', 5, 0, 10),
  int('notifications.farmerAttachmentMaxMb', 'Notifications', 'Farmer notification: attachment size', 10, 1, 50, 'MB'),
  // Area alerts
  int('areaAlerts.crossAreaWindowDays', 'Area alerts', 'Cross-area sales window', 30, 1, 365, 'days'),
  // Billing
  text('billing.poiPrefix', 'Billing', 'Product Order Invoice prefix', 'POI', 10, {
    hint: 'Number format POI/<seller code>/FY/000001: one series per seller (Distributor code, or SCT for the Main Company)',
  }),
  text('billing.fsiPrefix', 'Billing', 'Farmer Sales Invoice prefix', 'FSI', 10, {
    hint: 'Number format FSI/<seller code>/FY/000001: one series per selling Distributor',
  }),
  bool('billing.resetEachFinancialYear', 'Billing', 'Restart numbering each financial year', true),
  // Orders (Q194 / Q79)
  int('orders.supplierReminderDays', 'Orders', 'Remind supplier about unanswered orders after', 2, 0, 60, 'days', {
    hint: 'Daily reminder to the supplier Distributor (or SCT Admins for Main Company orders) while an order stays Submitted. 0 = off',
  }),
  text('invoice.signatory', 'Billing', 'Authorised signatory (invoices)', '', 100, { assumed: true }),
  text('invoice.terms', 'Billing', 'Invoice terms & conditions', '', 1000, { assumed: true }),
  // Products
  {
    key: 'products.packsPerProduct',
    group: 'Products',
    label: 'Pack sizes per product',
    type: 'enum',
    default: 'MANY',
    options: [
      { value: 'MANY', label: 'Many: each pack size has its own prices' },
      { value: 'ONE', label: 'One: each pack size is a separate product' },
    ],
    hint: 'Decision C3. Prices are always kept per pack size, so either answer fits.',
    assumed: true,
  },
  // Reports
  int('reports.distributorMaxRangeMonths', 'Reports', 'Distributor report max range', 12, 1, 60, 'months'),
  // Step 20: Reports & Downloads.
  int('reports.farmerMaxRangeMonths', 'Reports', 'Farmer report max range', 12, 1, 60, 'months', { assumed: true }),
  int('reports.officerMaxRangeMonths', 'Reports', 'Officer report max range', 0, 0, 120, 'months', {
    hint: '0 = no limit (Officer PRD: no fixed maximum)',
  }),
  int('reports.backgroundAboveRows', 'Reports', 'Prepare in the background above', 5000, 100, 100000, 'rows', {
    assumed: true,
    hint: 'Larger exports are prepared in the background and notified',
  }),
  int('reports.maxExportRows', 'Reports', 'Maximum rows per export', 100000, 1000, 500000, 'rows', { assumed: true }),
  int('reports.exportRetentionDays', 'Reports', 'Keep prepared files for', 7, 1, 90, 'days', {
    assumed: true,
    hint: 'Prepared files are deleted after this',
  }),
  // Officer
  int('officer.taskReminderMinutes', 'Officer', 'Task reminder before end', 60, 5, 1440, 'minutes'),
  // Distributor tasks (step 18a)
  time('distributorTasks.dueReminderTime', 'Distributor tasks', 'Due-date reminder time', '08:00', { assumed: true }),
  int('officer.assignedVisitGraceDays', 'Officer', 'Assigned visit grace', 3, 0, 30, 'days'),
  {
    key: 'officer.distributorActivityPeriod',
    group: 'Officer',
    label: 'Distributor activity default period',
    type: 'enum',
    default: 'current_month',
    options: [
      { value: 'current_month', label: 'Current month' },
      { value: 'last_month', label: 'Last month' },
      { value: 'last_30_days', label: 'Last 30 days' },
    ],
  },
  // Officer App O4.5 / O4.6 (Admin Panel A19 "Farmer field-level permissions"): no fixed default list.
  // Managed in Masters → Officer Field Permissions (/officer-field-permissions), hidden from the generic list.
  text('officer.farmerEditableFields', 'Officer', 'Farmer fields Officers may edit', '', 500, {
    hidden: true,
    managedIn: 'Masters → Officer Field Permissions',
    hint:
      'Comma-separated field keys: firstName, lastName, mobile, dateOfBirth, address, farmAddress, farmLocation, ' +
      'whatsappConfirmed, language, farmName, landArea, landUnitId, cropIds. Empty = none (all read-only).',
  }),
  // Ranking
  int('ranking.newVisitGapMinutes', 'Ranking', 'New visit after a gap of', 30, 1, 1440, 'minutes', {
    hint: 'A visit starts when the app is opened or returns after this gap (the app applies it)',
  }),
  int('ranking.minSessionSeconds', 'Ranking', 'Minimum session', 10, 1, 600, 'seconds', {
    hint: 'Shorter sessions are not counted as a visit',
  }),
  int('ranking.sessionCapMinutes', 'Ranking', 'Session cap', 120, 5, 1440, 'minutes', { hint: 'Time counted per session at most' }),
  // Company
  text('company.name', 'Company', 'Company name (invoices)', '', 150),
  text('company.address', 'Company', 'Company address (invoices)', '', 500),
  text('company.gstin', 'Company', 'Company GSTIN', '', 15),
  text('company.supportPhone', 'Company', 'Support phone', '', 20),
  text('company.helplineHours', 'Company', 'Helpline hours', '', 100, { hint: 'e.g. Mon–Sat, 9:00–18:00' }),
  text('company.logoUrl', 'Company', 'Logo URL (invoices)', '', 500, { hint: 'https URL of the logo printed on invoices', assumed: true }),
];

export const SETTINGS_BY_KEY = new Map(SETTINGS.map((s) => [s.key, s]));
