import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveSafePath } from "../security.js";
import type { SessionManager } from "../sessionManager.js";
import { actionResult, errorResult, sessionIdParam, withSession } from "./common.js";

export function registerInteractionTools(server: McpServer, manager: SessionManager): void {
  server.tool(
    "browser_click",
    "Perform a click on a web page element identified by its snapshot ref.",
    {
      sessionId: sessionIdParam,
      ref: z.string().describe("Exact target element reference from the page snapshot (e.g. 'e5')."),
      element: z.string().optional().describe("Human-readable description of the target element."),
      doubleClick: z.boolean().optional().default(false).describe("Whether to double-click instead of single-click."),
      button: z.enum(["left", "right", "middle"]).optional().default("left").describe("Mouse button to click."),
      modifiers: z
        .array(z.enum(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]))
        .optional()
        .describe("Modifier keys to hold during click."),
    },
    async ({ sessionId, ref, element, doubleClick, button, modifiers }) =>
      withSession(manager, sessionId, async (session) => {
        const locator = session.resolveRef(ref, element);
        if (doubleClick) {
          await locator.dblclick({ button, modifiers });
        } else {
          await locator.click({ button, modifiers });
        }
        return actionResult(manager, session, `${doubleClick ? "Double-clicked" : "Clicked"} ${element ?? ref}`);
      }),
  );

  server.tool(
    "browser_type",
    "Type text into an editable element identified by its snapshot ref.",
    {
      sessionId: sessionIdParam,
      ref: z.string().describe("Exact target element reference from the page snapshot (e.g. 'e3')."),
      element: z.string().optional().describe("Human-readable description of the target element."),
      text: z.string().describe("Text to type into the element."),
      submit: z.boolean().optional().default(false).describe("Whether to press Enter after typing."),
      slowly: z
        .boolean()
        .optional()
        .default(false)
        .describe("Whether to type one character at a time instead of filling at once."),
    },
    async ({ sessionId, ref, element, text, submit, slowly }) =>
      withSession(manager, sessionId, async (session) => {
        const locator = session.resolveRef(ref, element);
        if (slowly) {
          await locator.click();
          await locator.pressSequentially(text);
        } else {
          await locator.fill(text);
        }
        if (submit) {
          await locator.press("Enter");
        }
        return actionResult(manager, session, `Typed text into ${element ?? ref}${submit ? " and submitted" : ""}`);
      }),
  );

  server.tool(
    "browser_fill_form",
    "Fill multiple form fields at once using their snapshot refs.",
    {
      sessionId: sessionIdParam,
      fields: z
        .array(
          z.object({
            name: z.string().describe("Human-readable field name."),
            type: z
              .enum(["textbox", "checkbox", "radio", "combobox", "slider"])
              .describe("Type of the form field."),
            ref: z.string().describe("Exact snapshot ref of the field."),
            value: z
              .union([z.string(), z.boolean()])
              .describe("Value to set (string for textbox/combobox/slider, boolean for checkbox/radio)."),
          }),
        )
        .min(1)
        .describe("Form fields to populate."),
    },
    async ({ sessionId, fields }) =>
      withSession(manager, sessionId, async (session) => {
        for (const field of fields) {
          const locator = session.resolveRef(field.ref, field.name);
          switch (field.type) {
            case "textbox":
            case "slider":
              await locator.fill(String(field.value));
              break;
            case "checkbox":
              await locator.setChecked(Boolean(field.value));
              break;
            case "radio":
              if (field.value) {
                await locator.check();
              }
              break;
            case "combobox":
              await locator.selectOption(String(field.value));
              break;
          }
        }
        return actionResult(manager, session, `Filled ${fields.length} form field(s)`);
      }),
  );

  server.tool(
    "browser_select_option",
    "Select one or more options in a dropdown (<select>) element.",
    {
      sessionId: sessionIdParam,
      ref: z.string().describe("Exact target <select> element ref from the page snapshot."),
      element: z.string().optional().describe("Human-readable description of the dropdown."),
      values: z.array(z.string()).min(1).describe("Option values or labels to select."),
    },
    async ({ sessionId, ref, element, values }) =>
      withSession(manager, sessionId, async (session) => {
        const locator = session.resolveRef(ref, element);
        await locator.selectOption(values);
        return actionResult(manager, session, `Selected option(s) [${values.join(", ")}] in ${element ?? ref}`);
      }),
  );

  server.tool(
    "browser_hover",
    "Hover the mouse pointer over an element identified by its snapshot ref.",
    {
      sessionId: sessionIdParam,
      ref: z.string().describe("Exact target element ref from the page snapshot."),
      element: z.string().optional().describe("Human-readable description of the element."),
    },
    async ({ sessionId, ref, element }) =>
      withSession(manager, sessionId, async (session) => {
        const locator = session.resolveRef(ref, element);
        await locator.hover();
        return actionResult(manager, session, `Hovered over ${element ?? ref}`);
      }),
  );

  server.tool(
    "browser_drag",
    "Perform drag and drop between two elements identified by their snapshot refs.",
    {
      sessionId: sessionIdParam,
      startRef: z.string().describe("Exact source element ref from the page snapshot."),
      startElement: z.string().optional().describe("Human-readable description of source element."),
      endRef: z.string().describe("Exact destination element ref from the page snapshot."),
      endElement: z.string().optional().describe("Human-readable description of destination element."),
    },
    async ({ sessionId, startRef, startElement, endRef, endElement }) =>
      withSession(manager, sessionId, async (session) => {
        const source = session.resolveRef(startRef, startElement);
        const target = session.resolveRef(endRef, endElement);
        await source.dragTo(target);
        return actionResult(
          manager,
          session,
          `Dragged ${startElement ?? startRef} to ${endElement ?? endRef}`,
        );
      }),
  );

  server.tool(
    "browser_press_key",
    "Press a keyboard key or key combination (e.g. 'Enter', 'ArrowDown', 'Control+A').",
    {
      sessionId: sessionIdParam,
      key: z.string().describe("Key name or shortcut recognized by Playwright Keyboard.press()."),
    },
    async ({ sessionId, key }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        await page.keyboard.press(key);
        return actionResult(manager, session, `Pressed key "${key}"`);
      }),
  );

  server.tool(
    "browser_file_upload",
    "Upload one or more files to a file input or trigger the next file chooser.",
    {
      sessionId: sessionIdParam,
      ref: z
        .string()
        .optional()
        .describe("Optional snapshot ref of an <input type='file'> or button that opens a file chooser."),
      element: z.string().optional().describe("Human-readable description of the file input/button."),
      paths: z
        .array(z.string())
        .optional()
        .describe("Absolute file paths to upload. Omit to cancel/clear."),
    },
    async ({ sessionId, ref, element, paths }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        const policy = manager.getSecurityPolicy();
        const files = await Promise.all((paths ?? []).map((p) => resolveSafePath(p, policy)));

        if (ref) {
          const locator = session.resolveRef(ref, element);
          try {
            await locator.setInputFiles(files);
          } catch {
            const [chooser] = await Promise.all([
              page.waitForEvent("filechooser", { timeout: 5000 }),
              locator.click(),
            ]);
            await chooser.setFiles(files);
          }
        } else {
          const chooser = await page.waitForEvent("filechooser", { timeout: 5000 });
          await chooser.setFiles(files);
        }

        return actionResult(
          manager,
          session,
          files.length > 0 ? `Uploaded ${files.length} file(s)` : "Cleared file upload selection",
        );
      }),
  );

  server.tool(
    "browser_handle_dialog",
    "Accept or dismiss a pending browser JavaScript dialog (alert, confirm, prompt).",
    {
      sessionId: sessionIdParam,
      accept: z.boolean().describe("True to accept/OK the dialog, false to dismiss/Cancel."),
      promptText: z.string().optional().describe("Optional text to enter for prompt() dialogs."),
    },
    async ({ sessionId, accept, promptText }) => {
      try {
        // Handle pending dialog outside runExclusive so we never deadlock behind a
        // queued click/navigation that triggered alert/confirm/prompt.
        const session = manager.getExistingSession(sessionId);
        const outcome = await session.handleDialog(accept, promptText);
        return await session.runExclusive(() =>
          actionResult(
            manager,
            session,
            `${outcome.action} ${outcome.type} dialog ("${outcome.message}")`,
          ),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
