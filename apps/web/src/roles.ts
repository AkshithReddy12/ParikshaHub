/** The roles the gateway issues, and what each sees in the menu. */
/** As in @ph/platform's identity.ts (the gateway issues these). */
export const ROLES = [
  'CANDIDATE',
  'BOARD_ADMIN',
  'CONTROLLER',
  'FINANCE',
  'SUBJECT_EXPERT',
  'EVALUATOR',
  'HELPDESK',
  'INVIGILATOR',
  'DEPARTMENT',
  'HUB',
] as const;
export type Role = (typeof ROLES)[number];

export const isRole = (value: unknown): value is Role =>
  typeof value === 'string' && (ROLES as readonly string[]).includes(value);

export const ROLE_LABEL: Record<Role, string> = {
  CANDIDATE: 'Candidate',
  BOARD_ADMIN: 'Board admin',
  CONTROLLER: 'Exam controller',
  FINANCE: 'Finance',
  SUBJECT_EXPERT: 'Subject expert',
  HUB: 'Scanning hub',
  INVIGILATOR: 'Invigilator',
  DEPARTMENT: 'Department',
  EVALUATOR: 'Evaluator',
  HELPDESK: 'Helpdesk',
};

export interface MenuItem {
  readonly label: string;
  readonly to: string;
  /** False until its screen is built: shown, but not a link. */
  readonly ready: boolean;
}

const QR: MenuItem = { label: 'Admit card check', to: '/check', ready: true };

/** Each role's screens, in the order of its work. Screens arrive role by role (docs/solution.md §8). */
export const MENU: Record<Role, readonly MenuItem[]> = {
  CANDIDATE: [
    { label: 'Application', to: '/me/application', ready: false },
    { label: 'Fees', to: '/me/fees', ready: false },
    { label: 'Admit card', to: '/me/admit-card', ready: false },
    { label: 'Marks', to: '/me/marks', ready: false },
  ],
  BOARD_ADMIN: [
    { label: 'Exam setup', to: '/admin/catalog', ready: false },
    { label: 'Cancel a centre', to: '/admin/centres', ready: false },
    { label: 'Allocation runs', to: '/admin/allocation', ready: false },
    { label: 'Admit cards', to: '/admin/admit-cards', ready: false },
    { label: 'Alerts', to: '/admin/alerts', ready: false },
  ],
  CONTROLLER: [
    { label: 'Allocation runs', to: '/admin/allocation', ready: false },
    { label: 'Admit cards', to: '/admin/admit-cards', ready: false },
    { label: 'Answer keys and scoring', to: '/admin/scoring', ready: false },
    { label: 'Notifications', to: '/admin/notifications', ready: false },
    { label: 'Alerts', to: '/admin/alerts', ready: false },
  ],
  FINANCE: [],
  SUBJECT_EXPERT: [],
  HUB: [{ label: 'Upload a batch', to: '/hub/sessions', ready: false }],
  INVIGILATOR: [QR],
  DEPARTMENT: [],
  EVALUATOR: [],
  HELPDESK: [QR],
};
