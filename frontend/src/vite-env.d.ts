/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
}

/** Build-time switch (vite.config.ts): true when the console runs the interlock in the page instead of calling an API. */
declare const __DEMO__: boolean;
