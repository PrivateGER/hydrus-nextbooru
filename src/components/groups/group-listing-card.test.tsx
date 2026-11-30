import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MergedGroup } from "@/lib/groups";
import { GroupListingCard } from "./group-listing-card";

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch, ...rest }: { href: string; children: ReactNode; prefetch?: boolean }) => (
    <a href={href} data-prefetch={String(prefetch)} {...rest}>
      {children}
    </a>
  ),
}));

type Member = MergedGroup["groups"][number];

const member = (id: number, sourceType: string, extra: Partial<Member> = {}): Member => ({
  id,
  sourceType: sourceType as Member["sourceType"],
  sourceId: String(id),
  title: null,
  translatedTitle: null,
  ...extra,
});

function family(groups: Member[], postCount: number, overrides: Partial<MergedGroup> = {}): MergedGroup {
  return {
    contentHash: "a".repeat(32),
    groups,
    postCount,
    creators: [],
    creatorCount: 0,
    // Raw Hydrus positions are all 0 here, as on most Twitter groups.
    posts: Array.from({ length: Math.min(postCount, 10) }, (_, i) => ({
      postId: i + 1,
      groupId: groups[0].id,
      position: 0,
      post: { id: i + 1, hash: `${i}`.padStart(64, "0"), width: 100, height: 100 },
    })),
    ...overrides,
  };
}

describe("GroupListingCard", () => {
  it("numbers thumbnails 1..n and names them by page, even when every raw position is 0", () => {
    const html = renderToStaticMarkup(<GroupListingCard group={family([member(5, "TWITTER")], 3)} />);

    const badges = [...html.matchAll(/aria-hidden="true" class="absolute[^"]*">(\d+)</g)].map((m) => m[1]);
    expect(badges).toEqual(["1", "2", "3"]);
    expect(html).toContain('aria-label="Page 1 of 3"');
    expect(html).toContain('aria-label="Page 3 of 3"');
    expect(html).not.toMatch(/>0</);
  });

  it("headlines a merged Pixiv work with its collection title and links everything to the Pixiv group", () => {
    const html = renderToStaticMarkup(
      <GroupListingCard
        group={family(
          [member(48261, "PIXIV"), member(48262, "TITLE", { sourceId: "h", title: "In-class quiz" })],
          15
        )}
      />
    );

    expect(html).toMatch(/<h2[^>]*><a href="\/groups\/48261"[^>]*>In-class quiz<\/a><\/h2>/);
    expect(html).toContain('href="https://www.pixiv.net/artworks/48261"');
    expect(html).toContain('aria-label="In-class quiz, page 2 of 15"');
    expect(html).toContain('href="/groups/48261/read/1"');
    expect(html).toContain('data-prefetch="false"');
    expect(html).not.toContain("/groups/48262");
    // Image count pill is named, and the "+N more" tile jumps to ordinal 11.
    expect(html).toMatch(/15<span class="sr-only"> images<\/span>/);
    expect(html).toContain('href="/groups/48261#p11"');
  });

  it("keeps a 95-title family's header to one title plus a '+94 more titles' link", () => {
    const titles = Array.from({ length: 95 }, (_, i) =>
      member(1000 + i, "TITLE", { sourceId: `h${i}`, title: `promo ${i}` })
    );
    const html = renderToStaticMarkup(<GroupListingCard group={family(titles, 2)} />);

    expect(html).toContain(">promo 0</a>");
    expect(html).not.toContain("promo 1<");
    expect(html.match(/>Collection</g)).toHaveLength(1);
    expect(html).toContain("+94 more titles");
  });

  it("falls back to '<source> <id>' and truncates creators to two plus a count", () => {
    const html = renderToStaticMarkup(
      <GroupListingCard
        group={family([member(7, "PIXIV", { sourceId: "123" })], 2, {
          creators: ["alpha", "beta", "gamma"],
          creatorCount: 5,
        })}
      />
    );

    expect(html).toContain(">Pixiv 123</a>");
    expect(html).toContain(">alpha</a>");
    expect(html).toContain(">beta</a>");
    expect(html).not.toContain(">gamma</a>");
    expect(html).toMatch(/\+3<span class="sr-only"> more creators<\/span>/);
  });
});
