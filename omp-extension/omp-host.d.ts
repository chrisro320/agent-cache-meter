// omp resolves these imports at runtime inside the host; declared here for type-checking only.
declare module "@oh-my-pi/pi-coding-agent/config/registry" {
	export function lookup(id: string): { get(scope: unknown): unknown } | undefined;
}
declare module "@oh-my-pi/pi-tui" {
	export function nativeRendering(): boolean;
	export function signal<T>(value: T): { (): T; set(value: T): void; peek(): T };
}
declare module "@oh-my-pi/pi-tui/jsx-runtime" {
	export function jsx(type: string, props: object, key?: string): unknown;
}
