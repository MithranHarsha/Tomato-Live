import '@fastify/jwt';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export interface AuthUser {
  sub: string;
  role: Role;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AuthUser;
    user: AuthUser;
  }
}
