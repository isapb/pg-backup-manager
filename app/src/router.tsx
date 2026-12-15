import { createBrowserRouter } from "react-router";

import { Layout } from "./components/Layout";
import { Backups } from "./pages/Backups";
import { ConnectionEdit } from "./pages/ConnectionEdit";
import { Connections } from "./pages/Connections";
import { NewBackup } from "./pages/NewBackup";
import { Restore } from "./pages/Restore";

export const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { index: true, element: <Backups /> },
      { path: "connections", element: <Connections /> },
      { path: "connections/new", element: <ConnectionEdit /> },
      { path: "connections/:id", element: <ConnectionEdit /> },
      { path: "backup", element: <NewBackup /> },
      { path: "restore", element: <Restore /> },
    ],
  },
]);
