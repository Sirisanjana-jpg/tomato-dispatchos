import "http";

declare module "http" {
  interface IncomingMessage {
    rawBody?: Buffer;
  }
}

declare global {
  namespace Express {
    interface Request {
      auth?: {
        userId: string;
        role: "CUSTOMER" | "RESTAURANT" | "RIDER" | "ADMIN";
        sessionId: string;
        rawBody?: Buffer;
      };
    }
  }
}

export {};