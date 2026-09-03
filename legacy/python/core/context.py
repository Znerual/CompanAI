"""
Cordis-inspired plugin context for Python.

Mirrors DSH's `Context` semantics in miniature:
- `ctx.provide(name, service)` -> register a Service (like `super(ctx,'name')`)
- `ctx.get(name)` -> retrieve (or None)
- `ctx.require(name)` -> retrieve or raise
- `ctx.plugin(Plugin|Service)` -> mount child plugin with auto teardown
- `ctx.on(event, handler)` -> subscribe, returns disposer (reverse-order teardown)
- `ctx.effect(setup)` -> effect with disposer
- Events support: `emit`, `waterfall` (chain mutations), `bail` (first truthy stops)

Every registration is a reversible effect — when the Context is disposed, children
unwind in reverse registration order. This is the foundation for
`everything-is-a-plugin` without needing pnpm/TS.

Usage:
    ctx = Context()
    ctx.plugin(MyService)  # class extends Service
    ctx.on("companai/process:advanced", lambda evt: print(evt))
    ctx.emit("companai/process:advanced", {"stage":"ideation"})
"""

from __future__ import annotations

import asyncio
import inspect
import logging
from collections import defaultdict
from typing import Any, Callable, Dict, List, Optional, Type

logger = logging.getLogger("companai.core.context")

Disposer = Callable[[], Any]


class EventBus:
    def __init__(self) -> None:
        self._listeners: Dict[str, List[Callable]] = defaultdict(list)

    def on(self, event: str, handler: Callable) -> Disposer:
        self._listeners[event].append(handler)

        def disposer() -> None:
            if handler in self._listeners[event]:
                self._listeners[event].remove(handler)
        return disposer

    def emit(self, event: str, *args: Any, **kwargs: Any) -> List[Any]:
        """Emit to all listeners, collect results, swallow isolated failures (contained)."""
        results: List[Any] = []
        for h in list(self._listeners[event]):
            try:
                r = h(*args, **kwargs)
                # support async listeners synchronously: if coro, schedule
                if inspect.isawaitable(r):
                    # caller must handle async; we just warn
                    logger.warning("Async handler for %s returned awaitable in sync emit; ignored", event)
                results.append(r)
            except Exception as e:  # noqa: BLE001
                logger.exception("Listener for %s failed: %s", event, e)
        return results

    async def emit_async(self, event: str, *args: Any, **kwargs: Any) -> List[Any]:
        results: List[Any] = []
        for h in list(self._listeners[event]):
            try:
                r = h(*args, **kwargs)
                if inspect.isawaitable(r):
                    r = await r
                results.append(r)
            except Exception as e:  # noqa: BLE001
                logger.exception("Async listener for %s failed: %s", event, e)
        return results

    def waterfall(self, event: str, initial: Any, *extra: Any) -> Any:
        """
        Waterfall dispatch: each listener receives (value, *extra, next) and may
        mutate/replace value. Sequential, like DSH's `waterfall` mode.
        Handlers signature: handler(value, *extra) -> new_value (or None to keep)
        """
        value = initial
        for h in list(self._listeners[event]):
            try:
                nxt = h(value, *extra)
                if nxt is not None:
                    value = nxt
            except Exception as e:  # noqa: BLE001
                logger.exception("Waterfall %s handler failed: %s", event, e)
        return value

    def bail(self, event: str, *args: Any, **kwargs: Any) -> Optional[Any]:
        """Return first truthy handler result, like Cordis bail."""
        for h in list(self._listeners[event]):
            try:
                r = h(*args, **kwargs)
                if r:
                    return r
            except Exception as e:  # noqa: BLE001
                logger.exception("Bail %s handler failed: %s", event, e)
        return None

    @property
    def listeners(self) -> Dict[str, List[Callable]]:
        return self._listeners


class Context:
    """
    Shared plugin context — mirrors Cordis Context.

    Services live under `self._services[service_key]`.
    Events live on `self._bus`.
    Effects (disposers) unwind in reverse order on `dispose()`.
    Children contexts form a tree; disposing parent disposes children.
    """

    def __init__(self, parent: Optional["Context"] = None, name: str = "root"):
        self.name = name
        self._parent = parent
        self._services: Dict[str, Any] = {}
        self._bus = EventBus()
        self._disposers: List[Disposer] = []
        self._children: List["Context"] = []
        if parent is not None:
            parent._children.append(self)
        # service alias shortcuts (like ctx.sessions, ctx.tools) via __getattr__
        # actual services injected after mount

    # --- Services ----------------------------------------------------------

    def provide(self, key: str, service: Any) -> Disposer:
        if key in self._services:
            raise ValueError(f"Service {key!r} already provided in Context {self.name!r}")
        self._services[key] = service

        def disposer() -> None:
            self._services.pop(key, None)
        self._disposers.append(disposer)
        return disposer

    def get(self, key: str) -> Optional[Any]:
        if key in self._services:
            return self._services[key]
        if self._parent is not None:
            return self._parent.get(key)
        return None

    def require(self, key: str) -> Any:
        svc = self.get(key)
        if svc is None:
            raise KeyError(f"Required service {key!r} not found in Context {self.name!r}")
        return svc

    def has(self, key: str) -> bool:
        return self.get(key) is not None

    # --- Events ------------------------------------------------------------

    def on(self, event: str, handler: Callable) -> Disposer:
        d = self._bus.on(event, handler)
        self._disposers.append(d)
        return d

    def emit(self, event: str, *args: Any, **kwargs: Any) -> List[Any]:
        return self._bus.emit(event, *args, **kwargs)

    async def emit_async(self, event: str, *args: Any, **kwargs: Any) -> List[Any]:
        return await self._bus.emit_async(event, *args, **kwargs)

    def waterfall(self, event: str, initial: Any, *extra: Any) -> Any:
        return self._bus.waterfall(event, initial, *extra)

    def bail(self, event: str, *args: Any, **kwargs: Any) -> Optional[Any]:
        return self._bus.bail(event, *args, **kwargs)

    def effect(self, setup: Callable[[], Optional[Disposer]]) -> Disposer:
        """
        Run setup which may return a disposer; track disposer for unwind.
        Like Cordis ctx.effect().
        """
        disposer = setup()
        if disposer is not None:
            self._disposers.append(disposer)
            return disposer

        def noop() -> None: ...
        return noop

    # --- Plugin mounting ---------------------------------------------------

    def plugin(self, plugin: Any, config: Optional[Dict[str, Any]] = None) -> Disposer:
        """
        Mount a plugin.

        - If `plugin` is a `Service` subclass, instantiate with `plugin(self)` (or `plugin(self, config)`)
        - If `plugin` is an instance (Service or object with apply), call `apply(self, config?)`
        - If `plugin` is a function/module with `apply`, call it
        Returns disposer that unmounts and unwinds its effects.
        """
        child = Context(parent=self, name=getattr(plugin, "name", getattr(plugin, "__name__", str(plugin))))
        disposers: List[Disposer] = []

        # Resolve what to mount
        target = plugin
        instance: Any = None

        if isinstance(plugin, type) and issubclass(plugin, Service):
            # Service class form
            try:
                # try (ctx, config), then (ctx)
                if config is not None:
                    try:
                        instance = plugin(child, config)
                    except TypeError:
                        instance = plugin(child)
                else:
                    instance = plugin(child)
            except Exception as e:
                raise RuntimeError(f"Failed to instantiate Service plugin {plugin}: {e}") from e
            target = instance
        elif hasattr(plugin, "apply") and callable(getattr(plugin, "apply")):
            # object with apply
            try:
                if config is not None:
                    try:
                        plugin.apply(child, config)  # type: ignore
                    except TypeError:
                        plugin.apply(child)  # type: ignore
                else:
                    plugin.apply(child)  # type: ignore
            except Exception as e:
                raise RuntimeError(f"Plugin apply failed for {plugin}: {e}") from e
        elif callable(plugin):
            # function form: apply(ctx, config)
            try:
                if config is not None:
                    try:
                        plugin(child, config)
                    except TypeError:
                        plugin(child)
                else:
                    plugin(child)
            except Exception as e:
                raise RuntimeError(f"Function plugin {plugin} failed: {e}") from e
        else:
            raise TypeError(f"Unknown plugin type: {plugin!r}")

        # Child accumulates its own disposers; parent tracks child's unwind
        def dispose_child() -> None:
            # unwind child's disposers in reverse
            for d in reversed(child._disposers):
                try:
                    d()
                except Exception as e:  # noqa: BLE001
                    logger.exception("Disposer failed on %s: %s", child.name, e)
            # dispose grandchildren
            for c in list(child._children):
                try:
                    c.dispose()
                except Exception as e:  # noqa: BLE001
                    logger.exception("Child dispose failed %s: %s", c.name, e)
            # remove from parent
            if child in self._children:
                self._children.remove(child)

        self._children.append(child)
        self._disposers.append(dispose_child)
        return dispose_child

    # --- Lifecycle ---------------------------------------------------------

    def dispose(self) -> None:
        for d in reversed(self._disposers):
            try:
                r = d()
                if inspect.isawaitable(r):
                    # best effort — run loop if available
                    try:
                        asyncio.get_event_loop().run_until_complete(r)
                    except Exception:
                        pass
            except Exception as e:  # noqa: BLE001
                logger.exception("Dispose failed in %s: %s", self.name, e)
        self._disposers.clear()
        for c in list(self._children):
            c.dispose()
        self._children.clear()

    def __getattr__(self, key: str) -> Any:
        # allow ctx.service_name style (fallback to service registry)
        # Only if not a real attr and not _*
        if key.startswith("_"):
            raise AttributeError(key)
        svc = self.get(key)
        if svc is not None:
            return svc
        raise AttributeError(f"Context {self.name!r} has no service/attribute {key!r}")

    def __repr__(self) -> str:
        return f"<Context {self.name!r} services={list(self._services.keys())} children={len(self._children)} listeners={sum(len(v) for v in self._bus.listeners.values())}>"


# Base types for plugin authors


class Service:
    """Base class for service-providing plugins. Mirrors Cordis Service."""

    # Subclasses should set: name = "myService" and optionally inject = ["otherService"]
    name: str = "service"
    inject: List[str] = []

    def __init__(self, ctx: Context, *args: Any, **kwargs: Any):
        self.ctx = ctx
        # register self under self.name
        # subclasses may override name via class attr
        key = getattr(self, "name", self.__class__.name)
        # if inject present, ensure deps exist (wait semantics simplified to check)
        for dep in getattr(self, "inject", []):
            if not ctx.has(dep):
                logger.warning("Service %r inject-missing %r (would be PENDING in Cordis)", key, dep)
        ctx.provide(key, self)

    def dispose(self) -> None:
        pass


class Plugin:
    """Marker for function/object plugins. Optional convenience."""

    name: str = "plugin"
    inject: List[str] = []

    def apply(self, ctx: Context, config: Optional[Dict[str, Any]] = None) -> None:
        raise NotImplementedError
