import { useEffect, useState, type ReactNode } from "react";

import styles from "./Loading.module.css";

const Loading = ({
  label = "読み込み中…",
  timeoutFallback,
}: {
  label?: string;
  timeoutFallback?: ReactNode;
}) => {
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setTimedOut(true), 10_000);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className={styles.loading}>
      {timedOut ? (
        (timeoutFallback ?? (
          <div className={styles.error}>
            <p role="alert">接続できません。通信環境を確認してください。</p>
            <button
              type="button"
              className={styles.retryButton}
              onClick={() => window.location.reload()}
            >
              再読み込み
            </button>
          </div>
        ))
      ) : (
        <output aria-live="polite">{label}</output>
      )}
    </div>
  );
};

export default Loading;
