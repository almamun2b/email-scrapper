import type { Prisma } from './client.js';

/** Category and list names to row ids, cached for the life of the process (they are never renamed or removed). */
export class ListDirectory {
  private readonly ids = new Map<string, number>();
  private readonly creating = new Map<string, Promise<number>>();

  constructor(private readonly prisma: Prisma) {}

  /** The id of a list, or undefined if the database has never seen it. Creates nothing. */
  async find(cat: string, list: string): Promise<number | undefined> {
    const key = `${cat}\0${list}`;
    const known = this.ids.get(key);
    if (known !== undefined) return known;
    const row = await this.prisma.list.findFirst({ where: { name: list, category: { name: cat } }, select: { id: true } });
    if (row) this.ids.set(key, row.id);
    return row?.id;
  }

  /** The id of a list, created (with its category) when it is new. */
  ensure(cat: string, list: string): Promise<number> {
    const key = `${cat}\0${list}`;
    const known = this.ids.get(key);
    if (known !== undefined) return Promise.resolve(known);
    let p = this.creating.get(key);
    if (!p) {
      p = (async () => {
        const category = await this.prisma.category.upsert({ where: { name: cat }, update: {}, create: { name: cat }, select: { id: true } });
        const row = await this.prisma.list.upsert({ where: { categoryId_name: { categoryId: category.id, name: list } }, update: {}, create: { categoryId: category.id, name: list }, select: { id: true } });
        this.ids.set(key, row.id);
        return row.id;
      })().finally(() => this.creating.delete(key));
      this.creating.set(key, p);
    }
    return p;
  }
}
