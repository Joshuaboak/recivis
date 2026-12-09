/**
 * types.ts — Shared TypeScript interfaces for ReCivis.
 *
 * Contains all type definitions used across the client and server:
 * - User/permission models (three-tier RBAC)
 * - Chat message types (AI assistant conversation)
 * - Zoho CRM record shapes
 * - Invoice workflow context
 */

import type { UserPreferences } from './preferences';

export type { UserPreferences };

// --- Permission Model ---

/**
 * Effective permissions for a user session.
 * Computed as the intersection of their user_role AND reseller_role capabilities.
 * System admins (admin/ibm) bypass this — they get all permissions unconditionally.
 */
export interface UserPermissions {
  canCreateInvoices: boolean;
  canApproveInvoices: boolean;
  canSendInvoices: boolean;
  canViewAllRecords: boolean;
  canViewChildRecords: boolean;
  canModifyPrices: boolean;
  canUploadPO: boolean;
  canManageUsers: boolean;
  canViewReports: boolean;
  canExportData: boolean;
  canCreateEvaluations: boolean;
  /** May move a lead on to prospect once it has taken the trial. */
  canConvertLeads: boolean;
  maxEvaluationsPerAccount: number; // -1 = unlimited, 0 = disabled
  canExtendEvaluations: boolean;
  /** Org-level only (no user_role equivalent): may orders and licence keys be
   *  sent straight to the end customer instead of via the reseller. */
  canDirectCustomerComms: boolean;
  /** Org-level only: may this partner create and renew 30-day monthly
   *  subscription licences. */
  canMonthlySubscriptions: boolean;
  /**
   * Org-level only: does this partner have a Zoho CRM login.
   *
   * Decides whether the portal offers Open in CRM. Most partners have no CRM
   * account, so the link was a dead end for them. Defaults off.
   */
  canAccessCrm: boolean;
  /** Raise renewal orders from expiring/expired assets. Split from
   *  canCreateInvoices; still needs a user role that may create. */
  canCreateRenewals: boolean;
  /** Org-level only: may use the AI Order Assistant. */
  canUseOrderAssistant: boolean;
  /** Org-level only: may see the Orders section. */
  canViewOrders: boolean;
  /** Org-level only: may see coupons. */
  canViewCoupons: boolean;
  /** Month-end statements and subscription schedule. Split from
   *  canViewReports; still needs a user role that may view reports. */
  canViewFinancialReports: boolean;
}

// --- Organisation Model ---

/** A reseller/partner organisation. Synced from Zoho CRM Resellers module. */
export interface Reseller {
  id: string;
  name: string;
  email?: string;
  region?: string;
  currency?: string;
  partnerCategory?: string;
  directCustomerContact?: boolean;
  distributorId?: string;
  resellerRoleName?: string;
}

/**
 * Authenticated user session data.
 * Includes role info, permissions, and the reseller org they belong to.
 * Legacy compat fields (role, resellerId, etc.) are maintained for the AI system prompt.
 */
export interface User {
  email: string;
  name: string;
  reseller?: Reseller;
  userRoleName?: string;
  userRoleDisplayName?: string;
  resellerRoleName?: string;
  allowedResellerIds?: string[];
  permissions?: UserPermissions;
  /** This person's own settings, as opposed to what their partner may do. */
  preferences?: UserPreferences;
  // Legacy compat fields used by the AI system prompt
  role?: string;
  resellerId?: string;
  resellerName?: string;
  region?: string;
}

// --- Chat / AI Assistant ---

/** A single message in the AI invoice assistant conversation. */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  apiContent?: string; // Full content sent to API (may differ from display content, e.g. PO data)
  content: string;
  timestamp: Date;
  components?: MessageComponent[];
  isStreaming?: boolean;
  /** The tool calls made to produce this reply, for the AI Builder to inspect. */
  trace?: ToolTrace[];
  /**
   * How the automatic attach of an uploaded PO went for the order this reply
   * created. Shown at the top of the reply. The file itself is never kept.
   */
  poAttachment?: { fileName: string; invoiceId: string; ok: boolean; error?: string };
  /** The turn failed before anything was written, and can be sent again. Draws "Try again". */
  failed?: boolean;
  /**
   * A failed turn that has since been retried: the message that failed and the
   * one it answered. Neither is shown nor sent to the assistant again.
   */
  dropped?: boolean;
}

/** One tool call behind an assistant reply. */
export interface ToolTrace {
  name: string;
  args: string;
  ok: boolean;
  /** Present when the call failed or was refused. */
  error?: string;
  ms: number;
}

/** Rich components embedded in assistant messages (tables, invoice previews, etc). */
export type MessageComponent =
  | { type: 'table'; data: TableData }
  | { type: 'invoice-summary'; data: InvoiceSummary }
  | { type: 'sku-builder'; data: SKUBuilderState }
  | { type: 'options'; data: OptionSet }
  | { type: 'confirmation'; data: ConfirmationData }
  | { type: 'link'; data: LinkData };

/** Tabular data rendered as an HTML table in the chat. */
export interface TableData {
  headers: string[];
  rows: (string | number)[][];
  selectable?: boolean;
  onSelect?: string;
}

/** Invoice preview card shown in the chat before creation. */
export interface InvoiceSummary {
  account: string;
  contact: string;
  reseller: string;
  region: string;
  currency: string;
  invoiceDate: string;
  dueDate: string;
  lineItems: LineItemSummary[];
  subtotal: number;
  invoiceId?: string;
  invoiceUrl?: string;
}

/** A single line item within an invoice summary. */
export interface LineItemSummary {
  product: string;
  quantity: number;
  startDate: string;
  endDate: string;
  unitPrice: number;
  total: number;
}

/** State for the interactive product SKU builder wizard. */
export interface SKUBuilderState {
  step: number;
  product?: string;
  userType?: string;
  licensing?: string;
  model?: string;
  sku?: string;
}

/** Multiple-choice options presented to the user in chat. */
export interface OptionSet {
  question: string;
  options: { label: string; value: string }[];
  allowCustom?: boolean;
}

/** Confirm/cancel prompt shown before destructive actions. */
export interface ConfirmationData {
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
}

/** Clickable link rendered in the chat (e.g. "Open in CRM"). */
export interface LinkData {
  label: string;
  url: string;
  icon?: string;
}

// --- Zoho CRM ---

/** Generic Zoho CRM record with an ID and arbitrary fields. */
export interface ZohoRecord {
  id: string;
  [key: string]: unknown;
}

/** Paginated search result envelope from the Zoho CRM API. */
export interface ZohoSearchResult {
  data: ZohoRecord[];
  info?: {
    per_page: number;
    count: number;
    page: number;
    more_records: boolean;
  };
}

// --- Invoice Workflow ---

/**
 * Tracks the AI assistant's progress through the invoice creation workflow.
 * Phases: identify (find account) -> build (add line items) -> confirm -> post (create in CRM) -> report.
 */
export interface ConversationContext {
  phase: 'identify' | 'build' | 'confirm' | 'post' | 'report';
  account?: ZohoRecord;
  contact?: ZohoRecord;
  reseller?: ZohoRecord;
  lineItems?: unknown[];
  invoiceId?: string;
  invoiceType?: 'new' | 'renewal';
}
