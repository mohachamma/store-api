/** Who a product is for. "unisex" = adult women + men; "kids" = boys + girls. */
export const AUDIENCES = ["women", "men", "unisex", "boys", "girls", "kids"] as const;
export type Audience = (typeof AUDIENCES)[number];

/** Storefront departments (and the kids sub-departments) a product list can be filtered by. */
export const DEPARTMENTS = ["women", "men", "kids", "boys", "girls"] as const;
export type Department = (typeof DEPARTMENTS)[number];

const MEMBERS: Record<Department, Audience[]> = {
  women: ["women", "unisex"],
  men: ["men", "unisex"],
  kids: ["kids", "boys", "girls"],
  boys: ["boys", "kids"],
  girls: ["girls", "kids"],
};

/** Product audiences shown in a department. */
export const audiencesFor = (d: Department): Audience[] => MEMBERS[d];
