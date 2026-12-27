import type { D1Repository } from "./db/repository";
import type { Principal } from "./domain/access";
import type { Env } from "./types";

export type AppContext = { Bindings: Env; Variables: { repository: D1Repository; principal: Principal } };
