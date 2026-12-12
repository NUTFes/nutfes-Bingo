import { clsx } from "clsx";
import type { ReactNode } from "react";
import styles from "./NavigationBar.module.css";

interface NavigationBarProps {
  children: ReactNode;
  isCentered: boolean;
}

const NavigationBar = ({ children, isCentered }: NavigationBarProps) => {
  return (
    <div
      className={clsx(styles.navigationBar, {
        [styles.center]: isCentered,
      })}
    >
      {children}
    </div>
  );
};

export default NavigationBar;
