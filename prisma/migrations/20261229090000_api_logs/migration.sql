-- Developer API log: BROWN calls in and out, with scrubbed request and answer bodies
CREATE TABLE "api_logs" (
    "id" BIGSERIAL NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "direction" VARCHAR(3) NOT NULL,
    "method" VARCHAR(8) NOT NULL,
    "path" VARCHAR(300) NOT NULL,
    "status" INTEGER NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "caller" VARCHAR(100),
    "store_code" VARCHAR(20),
    "order_no" VARCHAR(40),
    "request_body" JSONB,
    "response_body" JSONB,
    "error" VARCHAR(500),

    CONSTRAINT "api_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "api_logs_created_at_idx" ON "api_logs"("created_at");
CREATE INDEX "api_logs_path_created_at_idx" ON "api_logs"("path", "created_at");
CREATE INDEX "api_logs_order_no_idx" ON "api_logs"("order_no");
