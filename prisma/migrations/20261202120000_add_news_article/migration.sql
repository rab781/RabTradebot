-- CreateTable
CREATE TABLE "NewsArticle" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "symbol" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "publishedAt" DATETIME NOT NULL,
    "sentimentScore" REAL NOT NULL,
    "authorityWeight" REAL NOT NULL,
    "fetchedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "NewsArticle_symbol_url_key" ON "NewsArticle"("symbol", "url");

-- CreateIndex
CREATE INDEX "NewsArticle_symbol_publishedAt_idx" ON "NewsArticle"("symbol", "publishedAt");
