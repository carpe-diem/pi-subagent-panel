/**
 * Keep a failing component from taking the session down: an error in render or input shows a one-line
 * notice in the component's place instead of throwing into pi's render loop.
 */
interface Component {
	render(width: number): string[];
	handleInput?(data: string): void;
	invalidate?(): void;
	dispose?(): void;
}

export function safeComponent<T extends Component>(name: string, inner: T): T & { invalidate(): void } {
	let failed: string | undefined;
	const stub = (width: number) => [`⚠ ${name} failed to render: ${failed}`.slice(0, Math.max(1, width))];
	return new Proxy(inner, {
		get(target, prop, receiver) {
			if (prop === "render")
				return (width: number) => {
					if (failed) return stub(width);
					try {
						return target.render(width);
					} catch (e) {
						failed = e instanceof Error ? e.message : String(e);
						return stub(width);
					}
				};
			if (prop === "handleInput")
				return (data: string) => {
					try {
						target.handleInput?.(data);
					} catch (e) {
						failed = e instanceof Error ? e.message : String(e);
					}
				};
			if (prop === "invalidate") return () => target.invalidate?.();
			return Reflect.get(target, prop, receiver);
		},
	}) as T & { invalidate(): void };
}
