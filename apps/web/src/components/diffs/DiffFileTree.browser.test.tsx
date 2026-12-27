import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { DiffFileTree } from "./DiffFileTree";

function findTreeRow(path: string): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (row) return row;
  }
  return null;
}

function row(container: HTMLElement, path: string) {
  return container
    .querySelector("file-tree-container")
    ?.shadowRoot?.querySelector(`button[data-type='item'][data-item-path="${path}"]`);
}

function rowOpacity(container: HTMLElement, path: string): string | undefined {
  const element = row(container, path);
  return element ? getComputedStyle(element).opacity : undefined;
}

it("dims viewed files and badges commented files that are known when the tree mounts", async () => {
  await using screen = await render(
    <DiffFileTree
      entries={[
        { path: "src/a.ts", status: "modified" },
        { path: "src/b.ts", status: "modified" },
      ]}
      dimmedPaths={["src/b.ts"]}
      commentCounts={new Map([["src/a.ts", 1]])}
      onSelectFile={() => {}}
      ariaLabel="Files"
    />,
  );

  await vi.waitFor(() => {
    expect(rowOpacity(screen.container, "src/a.ts")).toBe("1");
    expect(rowOpacity(screen.container, "src/b.ts")).toBe("0.2");
    expect(row(screen.container, "src/a.ts")?.querySelector('[title="1 comment"]')).not.toBeNull();
    expect(row(screen.container, "src/b.ts")?.querySelector('[title*="comment"]')).toBeNull();
  });
});

const tree = (
  <div className="flex h-[400px] w-[300px]">
    <DiffFileTree
      ariaLabel="Files"
      expansionKey="pull-request"
      entries={[
        { path: "src/alpha/one.ts", status: "modified" },
        { path: "src/beta/two.ts", status: "modified" },
      ]}
      onSelectFile={() => {}}
    />
  </div>
);

it("comes back with the folders it left collapsed when remounted under the same key", async () => {
  {
    await using _screen = await render(tree);
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).not.toBeNull());
    findTreeRow("src/beta/")!.click();
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).toBeNull());
  }

  await using _screen = await render(tree);
  await vi.waitFor(() => expect(findTreeRow("src/alpha/one.ts")).not.toBeNull());
  expect(findTreeRow("src/beta/")).not.toBeNull();
  expect(findTreeRow("src/beta/two.ts")).toBeNull();
});

it("keeps a collapsed parent folder from a later page collapsed after a remount and when it gains a folder", async () => {
  const firstPage = [
    { path: "early/one.ts", status: "modified" as const },
    { path: "other/two.ts", status: "modified" as const },
  ];
  const allPages = [
    ...firstPage,
    { path: "late/a/one.ts", status: "modified" as const },
    { path: "late/b/two.ts", status: "modified" as const },
  ];
  const paged = (entries: typeof allPages) => (
    <div className="flex h-[400px] w-[300px]">
      <DiffFileTree
        ariaLabel="Files"
        expansionKey="paged-pull-request"
        entries={entries}
        onSelectFile={() => {}}
      />
    </div>
  );
  {
    await using screen = await render(paged(firstPage));
    await vi.waitFor(() => expect(findTreeRow("early/one.ts")).not.toBeNull());
    await screen.rerender(paged(allPages));
    await vi.waitFor(() => expect(findTreeRow("late/a/one.ts")).not.toBeNull());
    findTreeRow("late/")!.click();
    await vi.waitFor(() => expect(findTreeRow("late/a/one.ts")).toBeNull());
  }

  await using screen = await render(paged(firstPage));
  await vi.waitFor(() => expect(findTreeRow("early/one.ts")).not.toBeNull());
  await screen.rerender(paged(allPages));
  await vi.waitFor(() => expect(findTreeRow("late/")).not.toBeNull());
  expect(findTreeRow("late/a/")).toBeNull();

  await screen.rerender(paged([...allPages, { path: "late/c/three.ts", status: "modified" }]));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Files5"));
  expect(findTreeRow("late/")).not.toBeNull();
  expect(findTreeRow("late/c/")).toBeNull();
});
