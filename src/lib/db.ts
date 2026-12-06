/**
 * db.ts — PostgreSQL connection pool and schema initialization.
 *
 * Defines the complete database schema for ReCivis:
 * - reseller_roles: Org-level permission caps (what a reseller org can do)
 * - resellers: Partner organizations, synced from Zoho CRM
 * - user_roles: Per-user permission levels (what an individual can do within their org)
 * - users: Individual user accounts (linked to a reseller + user role)
 * - audit_log: Tracks logins, user changes, and password resets
 * - password_reset_tokens: SHA-256 hashed tokens for self-service password reset
 *
 * Three-tier permission model:
 *   Effective permission = user_role AND reseller_role
 *   (A user can never exceed the caps set by their reseller org)
 */

import { Pool } from 'pg';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined,
  max: 10,
  idleTimeoutMillis: 30000,
});

export default pool;

let dbInitialized = false;

/**
 * Initialize database tables.
 *
 * Three-tier permission model:
 * 1. reseller_roles — what a reseller ORG is allowed to do (org-level caps)
 * 2. user_roles — what a USER within a reseller can do (user-level within org)
 * 3. Effective permission = reseller_role AND user_role (user can't exceed org caps)
 *
 * Only runs once per server lifecycle — subsequent calls are no-ops.
 */
export async function initDB() {
  if (dbInitialized) return;
  const client = await pool.connect();
  try {
    await client.query(`

      -- ============================================================
      -- RESELLER ROLES — org-level permission caps
      -- Controls what the reseller organization as a whole can do.
      -- A user within this reseller can never exceed these permissions.
      -- ============================================================
      CREATE TABLE IF NOT EXISTS reseller_roles (
        id SERIAL PRIMARY KEY,
        name VARCHAR(50) UNIQUE NOT NULL,
        display_name VARCHAR(100) NOT NULL,
        description TEXT,
        can_create_invoices BOOLEAN DEFAULT false,
        can_approve_invoices BOOLEAN DEFAULT false,
        can_send_invoices BOOLEAN DEFAULT false,
        can_view_all_records BOOLEAN DEFAULT false,
        can_view_child_records BOOLEAN DEFAULT false,
        can_modify_prices BOOLEAN DEFAULT false,
        can_upload_po BOOLEAN DEFAULT false,
        can_view_reports BOOLEAN DEFAULT false,
        can_export_data BOOLEAN DEFAULT false,
        can_create_evaluations BOOLEAN DEFAULT false,
        max_evaluations_per_account INTEGER DEFAULT 0,
        can_extend_evaluations BOOLEAN DEFAULT false,
        can_crm_access BOOLEAN DEFAULT false,
        is_system_role BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      -- ============================================================
      -- RESELLERS — master data synced from Zoho CRM
      -- One row per reseller organization.
      -- ============================================================
      CREATE TABLE IF NOT EXISTS resellers (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255),
        region VARCHAR(10),
        currency VARCHAR(10),
        partner_category VARCHAR(50),
        direct_customer_contact BOOLEAN DEFAULT false,
        distributor_id VARCHAR(50) REFERENCES resellers(id),
        reseller_role_id INTEGER REFERENCES reseller_roles(id),
        zoho_record_status VARCHAR(50) DEFAULT 'Available',
        is_active BOOLEAN DEFAULT true,
        synced_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      -- ============================================================
      -- USER ROLES — per-user permission level within a reseller org
      -- Controls what an individual user can do within their org.
      -- Effective permission = user_role AND reseller_role.
      -- ============================================================
      CREATE TABLE IF NOT EXISTS user_roles (
        id SERIAL PRIMARY KEY,
        name VARCHAR(50) UNIQUE NOT NULL,
        display_name VARCHAR(100) NOT NULL,
        description TEXT,
        can_create_invoices BOOLEAN DEFAULT false,
        can_approve_invoices BOOLEAN DEFAULT false,
        can_send_invoices BOOLEAN DEFAULT false,
        can_modify_prices BOOLEAN DEFAULT false,
        can_upload_po BOOLEAN DEFAULT false,
        can_view_reports BOOLEAN DEFAULT false,
        can_export_data BOOLEAN DEFAULT false,
        can_create_evaluations BOOLEAN DEFAULT false,
        can_extend_evaluations BOOLEAN DEFAULT false,
        can_manage_users BOOLEAN DEFAULT false,
        is_system_role BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      -- ============================================================
      -- USERS — individual user accounts
      -- Linked to a reseller org and assigned a user role within it.
      -- ============================================================
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        name VARCHAR(255) NOT NULL,
        reseller_id VARCHAR(50) REFERENCES resellers(id),
        user_role_id INTEGER REFERENCES user_roles(id),
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        last_login TIMESTAMP
      );

      -- ============================================================
      -- AUDIT LOG
      -- ============================================================
      CREATE TABLE IF NOT EXISTS audit_log (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        email VARCHAR(255),
        action VARCHAR(100) NOT NULL,
        details TEXT,
        ip_address VARCHAR(45),
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- ============================================================
      -- PASSWORD RESET TOKENS
      -- ============================================================
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        token VARCHAR(255) UNIQUE NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW()
      );

      -- Indexes
      CREATE INDEX IF NOT EXISTS idx_resellers_distributor ON resellers(distributor_id);
      CREATE INDEX IF NOT EXISTS idx_resellers_role ON resellers(reseller_role_id);
      CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
      CREATE INDEX IF NOT EXISTS idx_users_reseller ON users(reseller_id);
      CREATE INDEX IF NOT EXISTS idx_users_role ON users(user_role_id);
      CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id);
      CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_log_email ON audit_log(email);
      CREATE INDEX IF NOT EXISTS idx_reset_tokens_token ON password_reset_tokens(token);
      CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_tokens(user_id);

      -- ============================================================
      -- NOTIFICATION DISMISSALS — tracks which notifications a user
      -- has clicked or explicitly cleared. Entries older than 30 days
      -- are automatically ignored.
      -- ============================================================
      CREATE TABLE IF NOT EXISTS notification_dismissals (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        notification_key VARCHAR(150) NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, notification_key)
      );

      CREATE INDEX IF NOT EXISTS idx_notif_dismiss_user ON notification_dismissals(user_id);
      CREATE INDEX IF NOT EXISTS idx_notif_dismiss_created ON notification_dismissals(created_at);

      -- ============================================================
      -- USER PREFERENCES — settings belonging to a person, not to their
      -- organisation. Permissions say what a partner is allowed to do;
      -- these say how one of their staff likes the portal to behave, so
      -- they deliberately sit outside the permission model.
      --
      -- Key/value rather than a column per preference: these come and go
      -- with UI features and are read as a set, never queried across.
      -- ============================================================
      CREATE TABLE IF NOT EXISTS user_preferences (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        pref_key VARCHAR(100) NOT NULL,
        pref_value TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, pref_key)
      );

      CREATE INDEX IF NOT EXISTS idx_user_prefs_user ON user_preferences(user_id);

      -- Demo accounts practise against fixtures and never write to the live
      -- CRM. Deliberately a property of the user row rather than a session
      -- toggle: a real partner must not be one flag away from a demo session,
      -- or a demo one flag away from writing for real.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_demo BOOLEAN DEFAULT false;

      -- ============================================================
      -- PERMISSION OVERRIDES on resellers table
      -- NULL = use reseller_role default, true/false = override
      -- ============================================================
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_create_invoices BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_approve_invoices BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_send_invoices BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_view_all_records BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_view_child_records BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_modify_prices BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_upload_po BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_view_reports BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_export_data BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_create_evaluations BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_max_evaluations_per_account INTEGER;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_extend_evaluations BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_direct_customer_comms BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_monthly_subscriptions BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_convert_leads BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_crm_access BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS pay_on_card BOOLEAN DEFAULT false;

      -- Add evaluation columns to role tables (idempotent)
      ALTER TABLE reseller_roles ADD COLUMN IF NOT EXISTS can_create_evaluations BOOLEAN DEFAULT false;
      ALTER TABLE reseller_roles ADD COLUMN IF NOT EXISTS max_evaluations_per_account INTEGER DEFAULT 0;
      ALTER TABLE reseller_roles ADD COLUMN IF NOT EXISTS can_extend_evaluations BOOLEAN DEFAULT false;
      -- These two are no longer read. They were added with a default of false
      -- and no backfill, and the seed that sets them only runs on an empty
      -- table — so on every existing database they held false, and evaluations
      -- were ANDed against them and therefore impossible for any partner. The
      -- permission is the partner's now (see auth.ts). Kept so the column drop
      -- is a deliberate decision rather than a side effect of this comment.
      ALTER TABLE user_roles ADD COLUMN IF NOT EXISTS can_create_evaluations BOOLEAN DEFAULT false;
      ALTER TABLE user_roles ADD COLUMN IF NOT EXISTS can_extend_evaluations BOOLEAN DEFAULT false;

      -- Direct customer communication — org-level cap only (no user_role equivalent).
      -- Controls whether a partner may route orders/licence keys straight to the
      -- end customer instead of via the reseller.
      -- Added without a default so pre-existing presets land as NULL and can be
      -- told apart from a deliberate false. They predate the permission and could
      -- already pick "Direct to Customer", so they are granted it once rather than
      -- having it silently withdrawn; admins revoke per preset or per partner.
      -- The default only applies to presets created after this migration.
      ALTER TABLE reseller_roles ADD COLUMN IF NOT EXISTS can_direct_customer_comms BOOLEAN;
      UPDATE reseller_roles SET can_direct_customer_comms = true WHERE can_direct_customer_comms IS NULL;
      ALTER TABLE reseller_roles ALTER COLUMN can_direct_customer_comms SET DEFAULT false;

      -- Monthly subscriptions — org-level cap only. New capability nobody had
      -- before, so unlike the column above there is no backfill: every preset
      -- starts false and an admin opts a partner in.
      ALTER TABLE reseller_roles ADD COLUMN IF NOT EXISTS can_monthly_subscriptions BOOLEAN DEFAULT false;

      -- CRM access — org-level cap only. Whether this partner has a Zoho login
      -- at all, which decides whether the portal offers Open in CRM. Most
      -- partners have none, so the link was a dead end for them; it defaults
      -- off and an admin grants it to the few who do.
      --
      -- No backfill. The buttons were on show to everybody before this, but a
      -- link nobody can follow is not a permission being withdrawn.
      ALTER TABLE reseller_roles ADD COLUMN IF NOT EXISTS can_crm_access BOOLEAN DEFAULT false;

      -- Converting a lead to a prospect. This was hardcoded to admin/IBM, which
      -- left partners unable to move their own enquiry on when it downloaded the
      -- trial. It is ordinary partner work, so everybody gets it by default and
      -- an admin takes it away rather than granting it.
      --
      -- Wrapped so the backfill runs once. Plain UPDATEs here would re-grant the
      -- permission on every boot and undo whatever an admin had changed.
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'reseller_roles' AND column_name = 'can_convert_leads'
        ) THEN
          ALTER TABLE reseller_roles ADD COLUMN can_convert_leads BOOLEAN DEFAULT true;
          UPDATE reseller_roles SET can_convert_leads = true;
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'user_roles' AND column_name = 'can_convert_leads'
        ) THEN
          ALTER TABLE user_roles ADD COLUMN can_convert_leads BOOLEAN DEFAULT true;
          UPDATE user_roles SET can_convert_leads = true;
          -- Viewer is read-only by definition; converting writes.
          UPDATE user_roles SET can_convert_leads = false WHERE name = 'viewer';
        END IF;

        -- Creating renewals, split out of Create Orders so a partner can have
        -- one without the other. Seeded once from Create Orders — preset and
        -- per-partner override alike — so nobody gains or loses anything on
        -- the day this lands; after that the two are independent.
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'reseller_roles' AND column_name = 'can_create_renewals'
        ) THEN
          ALTER TABLE reseller_roles ADD COLUMN can_create_renewals BOOLEAN DEFAULT true;
          UPDATE reseller_roles SET can_create_renewals = COALESCE(can_create_invoices, false);
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'resellers' AND column_name = 'perm_create_renewals'
        ) THEN
          ALTER TABLE resellers ADD COLUMN perm_create_renewals BOOLEAN;
          UPDATE resellers SET perm_create_renewals = perm_create_invoices;
        END IF;

        -- Financial reports (month-end statements), split out of View Reports
        -- the same way: seeded once from it so access is unchanged on the day.
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'reseller_roles' AND column_name = 'can_view_financial_reports'
        ) THEN
          ALTER TABLE reseller_roles ADD COLUMN can_view_financial_reports BOOLEAN DEFAULT false;
          UPDATE reseller_roles SET can_view_financial_reports = COALESCE(can_view_reports, false);
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'resellers' AND column_name = 'perm_view_financial_reports'
        ) THEN
          ALTER TABLE resellers ADD COLUMN perm_view_financial_reports BOOLEAN;
          UPDATE resellers SET perm_view_financial_reports = perm_view_reports;
        END IF;
      END $$;

      -- Order Assistant (AI chat), viewing orders and viewing coupons. Everybody
      -- had all three before these existed, so presets default on (ADD COLUMN
      -- with a DEFAULT fills existing rows) and an admin takes them away.
      ALTER TABLE reseller_roles ADD COLUMN IF NOT EXISTS can_use_order_assistant BOOLEAN DEFAULT true;
      ALTER TABLE reseller_roles ADD COLUMN IF NOT EXISTS can_view_orders BOOLEAN DEFAULT true;
      ALTER TABLE reseller_roles ADD COLUMN IF NOT EXISTS can_view_coupons BOOLEAN DEFAULT true;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_use_order_assistant BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_view_orders BOOLEAN;
      ALTER TABLE resellers ADD COLUMN IF NOT EXISTS perm_view_coupons BOOLEAN;

      -- ============================================================
      -- ASSISTANT KNOWLEDGE — what the AI Builder has taught the Order
      -- Assistant. 'knowledge' rows are appended to the assistant's system
      -- prompt on every request, so a correction takes effect on the next
      -- message without a deploy. 'script' rows are saved prompts offered
      -- as one-click actions in the assistant.
      -- ============================================================
      CREATE TABLE IF NOT EXISTS assistant_knowledge (
        id SERIAL PRIMARY KEY,
        kind VARCHAR(20) NOT NULL DEFAULT 'knowledge',
        title VARCHAR(200) NOT NULL,
        content TEXT NOT NULL,
        enabled BOOLEAN DEFAULT true,
        created_by VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      -- ============================================================
      -- ASSISTANT EVENTS — everything the Order Assistant and the AI
      -- Builder do, kept for long-term analysis of what is commonly asked
      -- for and where it goes wrong. No foreign key to users: the row has
      -- to outlive the account, and logging must never fail a request.
      -- ============================================================
      CREATE TABLE IF NOT EXISTS assistant_events (
        id BIGSERIAL PRIMARY KEY,
        conversation_id VARCHAR(64),
        user_email VARCHAR(255),
        reseller_id VARCHAR(50),
        source VARCHAR(20) NOT NULL,
        kind VARCHAR(40) NOT NULL,
        name VARCHAR(100),
        detail JSONB,
        ok BOOLEAN,
        duration_ms INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_assistant_events_created ON assistant_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_assistant_events_kind ON assistant_events(kind, name);
      CREATE INDEX IF NOT EXISTS idx_assistant_events_conversation ON assistant_events(conversation_id);
    `);
    dbInitialized = true;
  } finally {
    client.release();
  }
}

/**
 * Query helper.
 */
export async function query(text: string, params?: unknown[]) {
  const result = await pool.query(text, params);
  return result;
}
