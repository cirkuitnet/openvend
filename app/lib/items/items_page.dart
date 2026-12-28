import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../bulk/selection.dart';
import '../bulk/selection_bar.dart';
import '../core/api.dart';
import '../core/data.dart';
import '../core/errors.dart';
import '../core/format.dart';
import '../theme.dart';
import '../to_fix/to_fix_list.dart';
import '../widgets/states.dart';
import 'item_filters.dart';
import 'item_view.dart';
import 'items_list.dart';

const _filters = <(ItemStatus?, String)>[
  (ItemStatus.active, 'For sale'),
  (ItemStatus.draft, 'Drafts'),
  (ItemStatus.sold, 'Sold'),
  (ItemStatus.archived, 'Archived'),
  (null, 'All'),
];

class ItemsPage extends ConsumerStatefulWidget {
  const ItemsPage({super.key});

  @override
  ConsumerState<ItemsPage> createState() => _ItemsPageState();
}

class _ItemsPageState extends ConsumerState<ItemsPage> {
  late final _search = TextEditingController(text: ref.read(itemsQueryProvider).text);
  final _scroll = ScrollController();
  Timer? _debounce;
  Timer? _again;

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_maybeLoadMore);
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _again?.cancel();
    _search.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _maybeLoadMore() {
    // No dimensions yet when the page sits behind another one, such as the add form.
    if (!mounted || !_scroll.hasClients || !_scroll.position.hasContentDimensions) return;
    if (_scroll.position.extentAfter > 900) return;
    final query = ref.read(itemsQueryProvider);
    if (query.toFix) unawaited(attempt(context, ref.read(toFixProvider(query).notifier).loadMore));
  }

  void _onSearch(String text) {
    _debounce?.cancel();
    _debounce = Timer(
      const Duration(milliseconds: 250),
      () => ref.read(itemsQueryProvider.notifier).setText(text.trim()),
    );
  }

  Future<void> _ask() async {
    _debounce?.cancel();
    await showDialog<void>(
      context: context,
      builder: (_) => SmartSearchDialog(initial: _search.text.trim()),
    );
  }

  @override
  Widget build(BuildContext context) {
    final query = ref.watch(itemsQueryProvider);
    final canAsk = ref.watch(aiFeaturesProvider).value?.search ?? false;
    final selecting = ref.watch(selectionProvider.select((s) => s != null));
    final items = query.toFix ? null : ref.watch(itemsProvider(query));
    final counts = ref.watch(statsProvider).value?.itemsByStatus;
    final pad = context.isWide ? 32.0 : 16.0;

    int? having(ItemStatus? s) {
      if (counts == null) return null;
      return s == null ? counts.values.fold<int>(0, (a, b) => a + b) : counts[s.toJson()] ?? 0;
    }

    // A window taller than the first page has nothing to scroll: fill it.
    void fill() => WidgetsBinding.instance.addPostFrameCallback((_) => _maybeLoadMore());
    if (query.toFix) {
      ref.listen(toFixProvider(query), (_, _) => fill());
    } else {
      // A refresh that failed leaves the old items on screen, so nobody would know.
      ref.listen(itemsProvider(query), (_, next) {
        _again?.cancel();
        if (next.isLoading || !next.hasError || !next.hasValue) return;
        _again = Timer(const Duration(seconds: 5), () => ref.invalidate(itemsProvider(query)));
      });
    }

    // The search was changed from elsewhere: a tag on an item, or the AI.
    ref.listen(itemsQueryProvider, (old, query) {
      if (_scroll.hasClients) _scroll.jumpTo(0);
      if (query.text == old?.text && query.tag == old?.tag || query.text == _search.text.trim()) return;
      _debounce?.cancel();
      _search.text = query.text;
    });

    final search = TextField(
      controller: _search,
      onChanged: _onSearch,
      textInputAction: TextInputAction.search,
      decoration: InputDecoration(
        hintText: 'Search items',
        prefixIcon: const Icon(Icons.search),
        isDense: true,
        suffixIcon: ListenableBuilder(
          listenable: _search,
          builder: (_, _) => Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (_search.text.isNotEmpty)
                IconButton(
                  tooltip: 'Clear search',
                  icon: const Icon(Icons.close),
                  onPressed: () {
                    _search.clear();
                    _onSearch('');
                  },
                ),
              if (canAsk) IconButton(tooltip: 'Search', icon: const Icon(Icons.auto_awesome_outlined), onPressed: _ask),
            ],
          ),
        ),
      ),
    );

    final toFix = ref.watch(statsProvider).value?.itemsToFix ?? 0;
    // One without items is only in the way, unless it is the one shown.
    bool offered(ItemStatus? status) =>
        status == ItemStatus.active ||
        status == null ||
        having(status) != 0 ||
        (!query.toFix && query.status == status);
    final states = [
      for (final (status, label) in _filters)
        if (offered(status)) ...[
          ChoiceChip(
            label: Text(switch (having(status)) {
              final n? when status == ItemStatus.draft && n > 0 => '$label ${count(n)}',
              _ => label,
            }),
            selected: !query.toFix && query.status == status,
            onSelected: (_) => ref.read(itemsQueryProvider.notifier).setStatus(status),
          ),
          if (status == ItemStatus.active && (toFix > 0 || query.toFix))
            ChoiceChip(
              label: Text('To fix ${count(toFix)}'),
              selected: query.toFix,
              onSelected: (_) => ref.read(itemsQueryProvider.notifier).showToFix(),
            ),
        ],
    ];
    final view = ref.watch(itemViewProvider) ?? (context.isWide ? ItemView.grid : ItemView.list);
    final found = query.toFix ? ref.watch(toFixProvider(query)).value?.total : items?.value?.total;

    return PopScope(
      // Android's back button: out of selecting first.
      canPop: !selecting,
      onPopInvokedWithResult: (popped, _) => popped ? null : ref.read(selectionProvider.notifier).clear(),
      child: Scaffold(
        floatingActionButton: context.isWide || selecting
            ? null
            : FloatingActionButton.extended(
                onPressed: () => context.go('/items/new'),
                icon: const Icon(Icons.add),
                label: const Text('Add item'),
              ),
        body: SafeArea(
          child: Column(
            children: [
              // Stays put, so another search is never far away.
              ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 72),
                child: Padding(
                  padding: selecting
                      ? EdgeInsets.fromLTRB(pad - 12, 12, context.isWide ? pad : 8, 12)
                      : EdgeInsets.fromLTRB(pad, 12, pad - 8, 12),
                  child: selecting
                      ? const SelectionBar()
                      : Row(
                          spacing: 4,
                          children: [
                            Expanded(child: search),
                            const FiltersButton(),
                            if (context.isWide)
                              Padding(
                                padding: const EdgeInsets.only(left: 8, right: 8),
                                child: FilledButton.icon(
                                  onPressed: () => context.go('/items/new'),
                                  icon: const Icon(Icons.add, size: 18),
                                  label: const Text('Add item'),
                                ),
                              ),
                          ],
                        ),
                ),
              ),
              Expanded(
                child: LayoutBuilder(
                  builder: (context, box) => ScrollConfiguration(
                    // One that can be dragged on phones too, instead of the usual one.
                    behavior: ScrollConfiguration.of(context).copyWith(scrollbars: false),
                    child: Scrollbar(
                      controller: _scroll,
                      interactive: true,
                      child: CustomScrollView(
                        controller: _scroll,
                        slivers: [
                          SliverToBoxAdapter(
                            child: SingleChildScrollView(
                              scrollDirection: Axis.horizontal,
                              padding: EdgeInsets.symmetric(horizontal: pad),
                              child: Row(spacing: 8, children: states),
                            ),
                          ),
                          if (query.narrowed)
                            SliverPadding(
                              padding: EdgeInsets.fromLTRB(pad, 10, pad, 0),
                              sliver: const SliverToBoxAdapter(child: ActiveFilters()),
                            ),
                          SliverPadding(
                            padding: EdgeInsets.fromLTRB(pad, 4, pad - 12, 4),
                            sliver: SliverToBoxAdapter(
                              child: _CountLine(
                                total: found,
                                onSelect: query.toFix || (found ?? 0) == 0
                                    ? null
                                    : ref.read(selectionProvider.notifier).start,
                                selecting: selecting,
                              ),
                            ),
                          ),
                          if (items?.value case ItemsWindow(similar: true, total: > 0))
                            SliverPadding(
                              padding: EdgeInsets.fromLTRB(pad, 0, pad, 12),
                              sliver: SliverToBoxAdapter(
                                child: Text(
                                  'Nothing matches "${query.text}" exactly. These are close:',
                                  style: context.text.bodyMedium,
                                ),
                              ),
                            ),
                          if (query.toFix)
                            ToFixList(query: query, padding: pad)
                          else
                            ...switch (items) {
                              AsyncValue(:final value?) when value.total == 0 => [
                                SliverToBoxAdapter(
                                  child: _Empty(query: query, hasAny: (having(null) ?? 0) > 0),
                                ),
                              ],
                              AsyncValue(:final value?) => [
                                SliverPadding(
                                  padding: EdgeInsets.symmetric(horizontal: pad),
                                  sliver: ItemsList(
                                    query: query,
                                    items: value,
                                    view: view,
                                    width: box.maxWidth - 2 * pad,
                                    scroll: _scroll,
                                  ),
                                ),
                              ],
                              AsyncValue(:final error?) => [
                                SliverToBoxAdapter(
                                  child: ErrorState(
                                    message: errorText(error),
                                    onRetry: () => ref.invalidate(itemsProvider(query)),
                                  ),
                                ),
                              ],
                              _ => [const SliverToBoxAdapter(child: LoadingState())],
                            },
                          const SliverPadding(padding: EdgeInsets.only(bottom: 96)),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// How many there are, and a way to start selecting that needs no holding.
class _CountLine extends StatelessWidget {
  const _CountLine({required this.total, required this.onSelect, required this.selecting});

  /// Null while it isn't known.
  final int? total;
  final VoidCallback? onSelect;
  final bool selecting;

  @override
  Widget build(BuildContext context) => ConstrainedBox(
    constraints: const BoxConstraints(minHeight: 48),
    child: Row(
      children: [
        Expanded(
          child: Text(
            total == null || total == 0 ? '' : plural(total!, 'item'),
            style: context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant),
          ),
        ),
        if (onSelect != null && !selecting) TextButton(onPressed: onSelect, child: const Text('Select')),
      ],
    ),
  );
}

class _Empty extends StatelessWidget {
  const _Empty({required this.query, required this.hasAny});
  final ItemsQuery query;
  final bool hasAny;

  @override
  Widget build(BuildContext context) {
    if (query.filters != noFilters) {
      return EmptyState(
        icon: Icons.filter_alt_off_outlined,
        title: 'Nothing matches these filters',
        message: query.status == null ? 'Try fewer of them.' : 'Try fewer of them, or look under All.',
      );
    }
    if (query.text.isNotEmpty) {
      return EmptyState(
        icon: Icons.search_off,
        title: 'No match for "${query.text}"',
        message: query.status == null
            ? 'Check the spelling, or try fewer words.'
            : 'It may have another status. Try All.',
      );
    }
    if (query.tag != null) {
      return EmptyState(
        icon: Icons.label_outline,
        title: 'Nothing here tagged "${query.tag}"',
        message: query.status == null
            ? 'No items have this tag.'
            : 'Items with this tag may have another status. Try All.',
      );
    }
    if (hasAny) {
      return const EmptyState(icon: Icons.sell_outlined, title: 'Nothing here', message: 'No items have this status.');
    }
    return EmptyState(
      icon: Icons.sell_outlined,
      title: 'No items yet',
      message: 'Add your first item, or connect a marketplace and OpenVend imports what you already have listed.',
      action: Wrap(
        spacing: 8,
        runSpacing: 8,
        alignment: WrapAlignment.center,
        children: [
          FilledButton(onPressed: () => context.go('/items/new'), child: const Text('Add item')),
          OutlinedButton(onPressed: () => context.go('/marketplaces'), child: const Text('Connect a marketplace')),
        ],
      ),
    );
  }
}
