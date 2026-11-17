-- CreateTable
CREATE TABLE "categories" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "lists" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "category_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "lists_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "runs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "pid" INTEGER,
    "argv" JSONB,
    "options" JSONB,
    "node" TEXT,
    "started_at" DATETIME NOT NULL,
    "ended_at" DATETIME,
    "duration_ms" INTEGER,
    "failed_files" INTEGER
);

-- CreateTable
CREATE TABLE "list_runs" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "run_id" TEXT NOT NULL,
    "list_id" INTEGER NOT NULL,
    "generation" INTEGER NOT NULL,
    "mode" TEXT,
    "sites" INTEGER,
    "resumed" BOOLEAN NOT NULL DEFAULT false,
    "fresh" BOOLEAN NOT NULL DEFAULT false,
    "started_at" DATETIME NOT NULL,
    "ended_at" DATETIME,
    "status" TEXT,
    "end_mode" TEXT,
    "duration_ms" INTEGER,
    "csv" TEXT,
    "counts" JSONB,
    "reasons" JSONB,
    "summary" TEXT,
    "legacy" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "list_runs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "list_runs_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lists" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "output_runs" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "run_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "list_id" INTEGER,
    "category_name" TEXT,
    "label" TEXT,
    "csv" TEXT,
    "stats" JSONB,
    "summary" TEXT,
    "created_at" DATETIME NOT NULL,
    CONSTRAINT "output_runs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "output_runs_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lists" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "pages" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "mode" TEXT NOT NULL,
    "page_key" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "fetched_at" DATETIME NOT NULL,
    "gone" BOOLEAN NOT NULL DEFAULT false,
    "url" TEXT,
    "title" TEXT,
    "etag" TEXT,
    "last_modified" TEXT,
    "emails" JSONB,
    "links" BLOB,
    "list_id" INTEGER,
    "site" TEXT,
    "run_id" TEXT,
    CONSTRAINT "pages_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lists" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "site_results" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "list_id" INTEGER NOT NULL,
    "generation" INTEGER NOT NULL,
    "site" TEXT NOT NULL,
    "run" TEXT NOT NULL,
    "written_at" DATETIME NOT NULL,
    "schema_version" INTEGER,
    "final_url" TEXT NOT NULL,
    "business" TEXT NOT NULL,
    "pages" INTEGER NOT NULL,
    "reused" INTEGER,
    "used_browser" BOOLEAN NOT NULL,
    "rate_limited" INTEGER,
    "budget_queued" INTEGER,
    "cap_queued" INTEGER,
    "error" TEXT,
    "error_detail" TEXT,
    "email_count" INTEGER NOT NULL DEFAULT 0,
    "resume" BLOB,
    "extra" JSONB,
    CONSTRAINT "site_results_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lists" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "site_emails" (
    "site_result_id" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "link" TEXT NOT NULL,
    "page_title" TEXT,
    "source" TEXT,
    "name_from" TEXT,

    PRIMARY KEY ("site_result_id", "position"),
    CONSTRAINT "site_emails_site_result_id_fkey" FOREIGN KEY ("site_result_id") REFERENCES "site_results" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "list_locks" (
    "list_id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "run_id" TEXT NOT NULL,
    "pid" INTEGER NOT NULL,
    "hostname" TEXT NOT NULL,
    "acquired_at" DATETIME NOT NULL,
    CONSTRAINT "list_locks_list_id_fkey" FOREIGN KEY ("list_id") REFERENCES "lists" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "import_sources" (
    "path" TEXT NOT NULL PRIMARY KEY,
    "size" BIGINT NOT NULL,
    "mtime_ms" BIGINT NOT NULL,
    "offset" BIGINT NOT NULL DEFAULT 0,
    "rows" INTEGER NOT NULL DEFAULT 0,
    "finished_at" DATETIME
);

-- CreateIndex
CREATE UNIQUE INDEX "categories_name_key" ON "categories"("name");

-- CreateIndex
CREATE UNIQUE INDEX "lists_category_id_name_key" ON "lists"("category_id", "name");

-- CreateIndex
CREATE INDEX "list_runs_list_id_started_at_idx" ON "list_runs"("list_id", "started_at");

-- CreateIndex
CREATE INDEX "list_runs_run_id_idx" ON "list_runs"("run_id");

-- CreateIndex
CREATE INDEX "output_runs_run_id_idx" ON "output_runs"("run_id");

-- CreateIndex
CREATE INDEX "pages_host_idx" ON "pages"("host");

-- CreateIndex
CREATE INDEX "pages_list_id_idx" ON "pages"("list_id");

-- CreateIndex
CREATE UNIQUE INDEX "pages_mode_page_key_key" ON "pages"("mode", "page_key");

-- CreateIndex
CREATE INDEX "site_results_list_id_generation_idx" ON "site_results"("list_id", "generation");

-- CreateIndex
CREATE INDEX "site_results_error_idx" ON "site_results"("error");

-- CreateIndex
CREATE UNIQUE INDEX "site_results_list_id_generation_site_key" ON "site_results"("list_id", "generation", "site");

-- CreateIndex
CREATE INDEX "site_emails_email_idx" ON "site_emails"("email");
