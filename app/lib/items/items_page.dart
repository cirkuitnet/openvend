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
import '../core/marketplaces.dart';
import '../core/paged.dart';
import '../theme.dart';
import '../to_fix/to_fix_list.dart';
import '../widgets/photo_view.dart';
import '../widgets/round_tick.dart';
import '../widgets/states.dart';
import '../widgets/stickers.dart';
import 'item_filters.dart';
import 'tags_dialogs.dart';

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

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_maybeLoadMore);
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _search.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _maybeLoadMore() {
    // No dimensions yet when the page sits behind another one, such as the add form.
    if (!mounted || !_scroll.hasClients || !_scroll.position.hasContentDimensions) return;
    if (_scroll.position.extentAfter > 900) return;
    final query = ref.read(itemsQueryProvider);
    final PagedNotifier<Object> list = query.toFix
        ? ref.read(toFixProvider(query).notifier)
        : ref.read(itemsProvider(query).notifier);
    unawaited(attempt(context, list.loadMore));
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
      ref.listen(itemsProvider(query), (_, _) => fill());
    }

    // The search was changed from elsewhere: a tag on an item, or the AI.
    ref.listen(itemsQueryProvider, (old, query) {
      if (query.text == old?.text && query.tag == old?.tag || query.text == _search.text.trim()) return;
      _debounce?.cancel();
      _search.text = query.text;
    });

    final search = TextField(
      controller: _search,
      onChanged: _onSearch,
      textInputAction: TextInputAction.search,
      decoration: InputDecoration(
        hintText: 'Search title, SKU, brand or tag',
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
    final states = [
      for (final (status, label) in _filters) ...[
        ChoiceChip(
          label: Text(switch (having(status)) {
            null => label,
            final n => '$label ${count(n)}',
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
    const narrowing = [SortChip(), FiltersChip(), _TagFilter()];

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
              if (selecting)
                Padding(
                  padding: EdgeInsets.fromLTRB(pad - 12, 16, context.isWide ? pad : 8, 12),
                  child: const SelectionBar(),
                ),
              Expanded(
                child: CustomScrollView(
                  controller: _scroll,
                  slivers: [
                    if (!selecting)
                      SliverPadding(
                        padding: EdgeInsets.fromLTRB(pad, 16, pad, 12),
                        sliver: SliverToBoxAdapter(
                          child: Row(
                            children: [
                              Expanded(child: search),
                              if (context.isWide) ...[
                                const SizedBox(width: 16),
                                FilledButton.icon(
                                  onPressed: () => context.go('/items/new'),
                                  icon: const Icon(Icons.add, size: 18),
                                  label: const Text('Add item'),
                                ),
                              ],
                            ],
                          ),
                        ),
                      ),
                    if (!selecting || context.isWide)
                      SliverToBoxAdapter(
                        child: SingleChildScrollView(
                          scrollDirection: Axis.horizontal,
                          padding: EdgeInsets.symmetric(horizontal: pad),
                          child: Row(
                            spacing: 8,
                            children: context.isWide ? [...narrowing, ...states] : [...states, ...narrowing],
                          ),
                        ),
                      ),
                    if (query.filters != noFilters)
                      SliverPadding(
                        padding: EdgeInsets.fromLTRB(pad, 10, pad, 0),
                        sliver: const SliverToBoxAdapter(child: ActiveFilters()),
                      ),
                    SliverPadding(padding: EdgeInsets.only(top: selecting && !context.isWide ? 4 : 16)),
                    if (items?.value case ItemPage(similar: true))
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
                        AsyncValue(:final value?) when value.items.isEmpty => [
                          SliverToBoxAdapter(
                            child: _Empty(query: query, hasAny: (having(null) ?? 0) > 0),
                          ),
                        ],
                        AsyncValue(:final value?) => [
                          SliverPadding(
                            padding: EdgeInsets.symmetric(horizontal: pad),
                            sliver: SliverGrid.builder(
                              gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
                                maxCrossAxisExtent: 230,
                                mainAxisSpacing: 16,
                                crossAxisSpacing: 12,
                                childAspectRatio: 0.7,
                              ),
                              itemCount: value.items.length,
                              itemBuilder: (_, i) => ItemCard(item: value.items[i]),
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
            ],
          ),
        ),
      ),
    );
  }
}

/// Narrows the list to one tag. Hidden until there are tags.
class _TagFilter extends ConsumerWidget {
  const _TagFilter();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final tags = ref.watch(tagsProvider).value ?? const <Tag>[];
    final selected = ref.watch(itemsQueryProvider.select((q) => q.tag));
    if (tags.isEmpty && selected == null) return const SizedBox.shrink();
    void pick(String? tag) => ref.read(itemsQueryProvider.notifier).setTag(tag);
    return MenuAnchor(
      style: const MenuStyle(maximumSize: WidgetStatePropertyAll(Size(320, 420))),
      menuChildren: [
        for (final tag in tags) MenuItemButton(onPressed: () => pick(tag.name), child: Text(tag.name)),
        const Divider(),
        MenuItemButton(
          leadingIcon: const Icon(Icons.edit_outlined),
          onPressed: () => showDialog<void>(context: context, builder: (_) => const ManageTagsDialog()),
          child: const Text('Edit tags'),
        ),
      ],
      builder: (_, menu, _) => InputChip(
        avatar: const Icon(Icons.label_outline, size: 18),
        label: Text(selected ?? 'Tags'),
        selected: selected != null,
        onPressed: () => menu.isOpen ? menu.close() : menu.open(),
        onDeleted: selected == null ? null : () => pick(null),
        deleteButtonTooltipMessage: 'Show all tags',
      ),
    );
  }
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

/// Opens the item. While someone is selecting, it ticks it.
class ItemCard extends ConsumerStatefulWidget {
  const ItemCard({super.key, required this.item});
  final ItemSummary item;

  @override
  ConsumerState<ItemCard> createState() => _ItemCardState();
}

class _ItemCardState extends ConsumerState<ItemCard> {
  bool _pointedAt = false;

  @override
  Widget build(BuildContext context) {
    final item = widget.item;
    // Null while nobody is selecting.
    final ticked = ref.watch(selectionProvider.select((s) => s?.has(item.id)));
    void tick() => ref.read(selectionProvider.notifier).toggle(item.id);
    return Semantics(
      checked: ticked,
      child: Card(
        shape: ticked ?? false
            ? RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
                side: BorderSide(color: context.colors.primary, width: 3),
              )
            : null,
        child: InkWell(
          onTap: ticked == null ? () => context.go('/items/${item.id}') : tick,
          onLongPress: ticked == null ? tick : null,
          onHover: (over) => setState(() => _pointedAt = over),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              AspectRatio(
                aspectRatio: 1,
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    PhotoView(item.coverPhotoUrl, thumbnail: 240),
                    Positioned(
                      left: 8,
                      bottom: 8,
                      child: PriceTag(status: item.status, cents: item.priceCents, currency: item.currency),
                    ),
                    if (ticked != null || _pointedAt)
                      Positioned(
                        left: 0,
                        top: 0,
                        child: RoundTick(
                          value: ticked ?? false,
                          onChanged: (_) => tick(),
                          label: 'Select ${item.title}',
                        ),
                      ),
                  ],
                ),
              ),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(12, 10, 12, 8),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        item.quantity > 1 ? '${item.title} (${item.quantity})' : item.title,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: context.text.bodyMedium?.copyWith(height: 1.25, fontWeight: FontWeight.w500),
                      ),
                      const Spacer(),
                      _Listings(item.listings),
                    ],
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

/// Where an item is listed, on one line: a dot per listing with the marketplace's name.
class _Listings extends ConsumerWidget {
  const _Listings(this.listings);
  final List<ListingBadge> listings;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final style = context.text.bodySmall;
    final markets = ref.watch(marketsProvider);
    if (listings.isEmpty) return Text('Not listed', style: style);
    return Text.rich(
      TextSpan(
        children: [
          for (final (i, l) in listings.indexed) ...[
            if (i > 0) const TextSpan(text: '   '),
            WidgetSpan(
              alignment: PlaceholderAlignment.middle,
              child: Container(
                width: 7,
                height: 7,
                margin: const EdgeInsets.only(right: 4),
                decoration: BoxDecoration(
                  color: StatusDot.listingColor(context, l.status, l.delistRequestedAt),
                  shape: BoxShape.circle,
                ),
              ),
            ),
            TextSpan(
              text: markets.name(l.marketplace),
              semanticsLabel:
                  '${markets.name(l.marketplace)}, ${listingStatusLabel(l.status, l.delistRequestedAt).toLowerCase()}',
            ),
          ],
        ],
      ),
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: style,
    );
  }
}
