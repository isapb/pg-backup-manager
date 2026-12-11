import { createBrowserRouter } from "react-router";

import { Layout } from "./components/Layout";
import { Backups } from "./pages/Backups";
import { NewBackup } from "./pages/NewBackup";
import { Restore } from "./pages/Restore";

export const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { index: true, element: <Backups /> },
      { path: "backup", element: <NewBackup /> },
      { path: "restore", element: <Restore /> },
    ],
  },
]);
