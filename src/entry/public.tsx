import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";

import { HomePage } from "@/features/user/home";
import { PrizesPage } from "@/features/user/prizes";
import { PublicSession } from "@/features/user/public-session";
import { BingoLanguageProvider } from "@/utils/i18n/provider";
import "@/styles/fonts.css";
import "@/styles/user/globals.css";

import { AppErrorBoundary } from "./AppErrorBoundary";
import { RouteMetadata } from "./RouteMetadata";

function NotFound() {
  return (
    <main>
      <h1>ページが見つかりません</h1>
      <a href="/">ホームへ戻る</a>
    </main>
  );
}

function PublicApp() {
  return (
    <BrowserRouter>
      <RouteMetadata />
      <AppErrorBoundary area="public">
        <Routes>
          <Route
            element={
              <BingoLanguageProvider>
                <PublicSession />
              </BingoLanguageProvider>
            }
          >
            <Route path="/" element={<HomePage />} />
            <Route path="/prizes" element={<PrizesPage />} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Routes>
      </AppErrorBoundary>
    </BrowserRouter>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");
createRoot(root).render(
  <StrictMode>
    <PublicApp />
  </StrictMode>,
);
