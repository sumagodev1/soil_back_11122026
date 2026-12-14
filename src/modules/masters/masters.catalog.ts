/**
 * The simple master lists of the Admin Panel (SCT Super Admin Panel §4.2). Each value has a name
 * (2–50, unique in its list), Marathi / Hindi names, an order and a status. Lists with their own
 * fields live elsewhere: locations (phase 11), Officer Position = designations (phase 12),
 * crops (step 10), notification templates (step 5).
 */
export interface MasterType {
  code: string;
  name: string;
  usedBy: string;
  /** Starter values from the PRDs, added only while the list is empty. */
  defaults: string[];
}

export const MASTER_TYPES: MasterType[] = [
  { code: 'season', name: 'Season', usedBy: 'Farmer farms and plantations', defaults: [] },
  { code: 'irrigation_source', name: 'Irrigation Source', usedBy: 'Farmer farms and plantations', defaults: [] },
  { code: 'soil_type', name: 'Soil Type', usedBy: 'Farmer farms and plantations', defaults: [] },
  { code: 'land_unit', name: 'Land Area Unit', usedBy: 'Farmer and Distributor apps', defaults: ['Acre', 'Bigha', 'Hectare', 'Guntha'] },
  {
    code: 'guidance_category',
    name: 'Crop Guidance Category',
    usedBy: 'Crop guidance',
    // PRD Farmer App Module 9 list (added only while the list is empty).
    defaults: [
      'Crop Information',
      'Land Preparation & Sowing',
      'Crop Management (stage-wise)',
      'SCT Vedic Guidance',
      'Pest & Disease Management',
      'Harvest & Post-harvest',
      'FAQs',
    ],
  },
  // Farmer App F27 Topic filter (C12 knowledge-topics, F7.8 / F7.9): matched by tag name on Knowledge items.
  { code: 'knowledge_topic', name: 'Knowledge Topic', usedBy: 'Knowledge Centre filters (Farmer App)', defaults: [] },
  { code: 'product_category', name: 'Product Category', usedBy: 'Products', defaults: [] },
  {
    code: 'complaint_type',
    name: 'Complaint Type',
    usedBy: 'Farmer support tickets',
    defaults: ['Product Quality', 'Product Not Available', 'Distributor / Dealer Issue', 'Visit Related', 'App Issue', 'Other'],
  },
  {
    code: 'query_type',
    name: 'Query Type',
    usedBy: 'Farmer support tickets',
    defaults: [
      'Crop Disease / Crop Problem',
      'Product Information',
      'Product Usage & Dosage',
      'Schedule Query',
      'Distributor Query',
      'Other',
    ],
  },
  {
    code: 'distributor_query_category',
    name: 'Distributor Query Category',
    usedBy: 'Distributor queries',
    defaults: ['Order', 'Payment', 'Product', 'Account & Profile', 'App Issue', 'Other'],
  },
  { code: 'task_priority', name: 'Task Priority', usedBy: 'Officer tasks', defaults: ['Low', 'Medium', 'High'] },
  {
    code: 'task_category',
    name: 'Task Category',
    usedBy: 'Officer tasks',
    defaults: ['Field Work', 'Office Work', 'Distributor Support', 'Training', 'Other'],
  },
  {
    code: 'distributor_task_type',
    name: 'Distributor Task Type',
    usedBy: 'Distributor tasks',
    defaults: ['Farmer Visit', 'Village Visit', 'Product Follow-up', 'Other'],
  },
  {
    // Step 18b: Officer visits (O5.5); "Critical Farmer Follow-up" is the purpose of a visit started from a priority farmer.
    code: 'visit_purpose_officer',
    name: 'Visit Purpose (Officer)',
    usedBy: 'Officer visits',
    defaults: ['Crop Inspection', 'Product Advice', 'Enquiry Follow-up', 'Complaint Follow-up', 'Critical Farmer Follow-up', 'Other'],
  },
  {
    code: 'visit_purpose_distributor',
    name: 'Visit Purpose (Distributor)',
    usedBy: 'Distributor farm visits',
    defaults: ['Product Advice', 'Crop Inspection', 'Follow-up', 'Farmer Request', 'Other'],
  },
  {
    code: 'visit_request_purpose',
    name: 'Visit Request Purpose (Distributor)',
    usedBy: 'Distributor visit requests to seniors',
    defaults: ['Farmer Visit', 'Village Meeting', 'Field Demonstration', 'Training', 'Other'],
  },
  { code: 'app_language', name: 'App Language', usedBy: 'All apps', defaults: ['Marathi', 'Hindi', 'English'] },
];

export const MASTER_TYPE_CODES = MASTER_TYPES.map((t) => t.code) as [string, ...string[]];
