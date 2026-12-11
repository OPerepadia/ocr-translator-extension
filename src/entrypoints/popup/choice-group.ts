import { CHECK_ICON, CHEVRON_ICON } from "@/entrypoints/content/icons";

/** Adds one radio choice per option of a hidden select. Picking one sets the select's value. */
export function fillChoicesFromSelect(
  select: HTMLSelectElement,
  choices: HTMLElement,
): void {
  choices.replaceChildren(
    ...Array.from(select.options, (option) => {
      const input = document.createElement("input");
      input.type = "radio";
      input.name = `${select.id}-choice`;
      input.value = option.value;
      input.checked = option.selected;
      // Runs before the change reaches the form, so the save sees the new value.
      input.addEventListener("change", () => {
        select.value = input.value;
      });
      const check = document.createElement("span");
      check.className = "settings-check";
      check.setAttribute("aria-hidden", "true");
      check.innerHTML = CHECK_ICON;
      const text = document.createElement("span");
      text.textContent = option.textContent;
      const label = document.createElement("label");
      label.className = "settings-choice";
      label.append(input, check, text);
      return label;
    }),
  );
}

/**
 * Card rows that open their choices in place, like the overlay menu.
 * `refresh` shows the current choice on each row again; `closeAll` closes every row.
 */
export function initChoiceGroups(card: HTMLElement): {
  refresh: () => void;
  closeAll: () => void;
} {
  const groups = Array.from(
    card.querySelectorAll<HTMLElement>(".settings-group"),
    (group) => ({
      head: part(group, ".settings-group-head", HTMLButtonElement),
      value: part(group, ".settings-value", HTMLElement),
      choices: part(group, ".settings-choices", HTMLElement),
    }),
  );
  const setExpanded = (
    group: (typeof groups)[number],
    expanded: boolean,
  ): void => {
    group.choices.hidden = !expanded;
    group.head.setAttribute("aria-expanded", String(expanded));
  };

  const refresh = (): void => {
    for (const { value, choices } of groups) {
      const checked = choices.querySelector("input:checked");
      value.textContent = checked?.closest("label")?.textContent?.trim() ?? "";
    }
  };

  for (const group of groups) {
    const { head, choices } = group;
    part(group.head, ".settings-chevron", HTMLElement).innerHTML = CHEVRON_ICON;

    head.addEventListener("click", (event) => {
      const expand = head.getAttribute("aria-expanded") !== "true";
      // Keep only one row open, so the popup stays short.
      for (const other of groups) {
        setExpanded(other, other === group && expand);
      }
      // Opened from the keyboard: move focus to the current choice.
      if (expand && event.detail === 0) {
        choices.querySelector<HTMLInputElement>("input:checked")?.focus();
      }
    });

    // Arrow keys also click the radios, so only a pointer pick closes the row.
    let usingPointer = false;
    choices.addEventListener("pointerdown", () => {
      usingPointer = true;
    });
    choices.addEventListener("keydown", (event) => {
      usingPointer = false;
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        setExpanded(group, false);
        head.focus();
      }
    });
    choices.addEventListener("click", (event) => {
      if (usingPointer && event.target instanceof HTMLInputElement) {
        setExpanded(group, false);
      }
    });
    choices.addEventListener("change", refresh);
  }

  const closeAll = (): void => {
    for (const group of groups) {
      setExpanded(group, false);
    }
  };

  refresh();
  return { refresh, closeAll };
}

/** Finds a required element inside `root`. */
export function part<T extends Element>(
  root: Element,
  selector: string,
  constructor: { new (): T },
): T {
  const element = root.querySelector(selector);
  if (!(element instanceof constructor)) {
    throw new Error(`Missing popup element: ${selector}`);
  }
  return element;
}
