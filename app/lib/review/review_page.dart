import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/page.dart';
import '../widgets/photo_view.dart';
import '../widgets/states.dart';
import '../widgets/stickers.dart';

/// Imported listings that might be items OpenVend already knows. A wrong link later takes
/// down the wrong listing, so a person decides.
class ReviewPage extends ConsumerStatefulWidget {
  const ReviewPage({super.key});

  @override
  ConsumerState<ReviewPage> createState() => _ReviewPageState();
}

class _ReviewPageState extends ConsumerState<ReviewPage> {
  bool _ignored = false;
  final _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_maybeLoadMore);
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  void _maybeLoadMore() {
    if (!mounted || _ignored || !_scroll.hasClients || !_scroll.position.hasContentDimensions) return;
    if (_scroll.position.extentAfter > 900) return;
    unawaited(attempt(context, ref.read(reviewProvider.notifier).loadMore));
  }

  @override
  Widget build(BuildContext context) {
    // Sorting a few leaves room for more, without anyone scrolling.
    ref.listen(reviewProvider, (_, _) => WidgetsBinding.instance.addPostFrameCallback((_) => _maybeLoadMore()));
    return AppPage(
      title: 'Review',
      intro: _ignored
          ? 'OpenVend leaves these listings alone. Bring one back to link it to an item.'
          : 'Imported listings that look like something you already have. Linking the same item '
                'across marketplaces is what lets OpenVend take it down everywhere once it sells.',
      controller: _scroll,
      actions: [
        TextButton(
          onPressed: () => setState(() => _ignored = !_ignored),
          child: Text(_ignored ? 'Back to review' : 'Show ignored'),
        ),
      ],
      slivers: _ignored ? const [SliverToBoxAdapter(child: _IgnoredList())] : const [_Queue(), _PossibleDuplicates()],
    );
  }
}

/// Cards below each other, built when they scroll into view. A card keeps its state when the
/// ones above it go.
class _Cards<T> extends StatelessWidget {
  const _Cards({required this.items, required this.id, required this.card, this.complete = true});
  final List<T> items;
  final String Function(T item) id;
  final Widget Function(T item) card;

  /// False while there is more to load: the last row says so.
  final bool complete;

  @override
  Widget build(BuildContext context) {
    final places = {for (final (i, item) in items.indexed) id(item): i};
    return SliverList.builder(
      itemCount: items.length + (complete ? 0 : 1),
      findChildIndexCallback: (key) => places[(key as ValueKey<String>).value],
      itemBuilder: (_, i) => i == items.length
          ? const LoadingState()
          : Padding(
              key: ValueKey(id(items[i])),
              padding: EdgeInsets.only(top: i > 0 ? 16 : 0),
              child: card(items[i]),
            ),
    );
  }
}

class _Queue extends ConsumerWidget {
  const _Queue();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final queue = ref.watch(reviewProvider);
    if (queue.value case final value? when value.entries.isNotEmpty) {
      return _Cards(
        items: value.entries,
        id: (e) => e.id,
        card: (e) => _ReviewCard(entry: e),
        complete: value.complete,
      );
    }
    return SliverToBoxAdapter(
      child: AsyncView(
        value: queue,
        onRetry: () => ref.invalidate(reviewProvider),
        builder: (_) => (ref.watch(duplicatesProvider).value?.pairs.isNotEmpty ?? false)
            ? const SizedBox.shrink()
            : EmptyState(
                icon: Icons.rule_outlined,
                title: 'All sorted',
                message: 'New listings show up here after an import, when one might match an item you have.',
                action: OutlinedButton(
                  onPressed: () => context.go('/marketplaces'),
                  child: const Text('Go to marketplaces'),
                ),
              ),
      ),
    );
  }
}

/// Items that look like one item added twice.
class _PossibleDuplicates extends ConsumerWidget {
  const _PossibleDuplicates();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final found = ref.watch(duplicatesProvider).value;
    final queue = ref.watch(reviewProvider).value;
    // After the queue, so not while more of that is still to come.
    if (found == null || found.pairs.isEmpty || !(queue?.complete ?? true)) {
      return const SliverToBoxAdapter(child: SizedBox.shrink());
    }
    final waiting = queue?.entries.isNotEmpty ?? false;
    return SliverMainAxisGroup(
      slivers: [
        SliverToBoxAdapter(
          child: Padding(
            padding: EdgeInsets.only(top: waiting ? 44 : 0, bottom: 16),
            child: Semantics(
              header: true,
              child: TipTitle(
                'Possible duplicates',
                'Items for sale with the same cover photo, or the same title, size and price. If you added one item '
                    'twice, keep one: it takes over the listings, photos, tags and missing details of the other. Nothing '
                    'changes on the marketplaces.',
                style: context.text.titleMedium,
              ),
            ),
          ),
        ),
        _Cards(
          items: found.pairs,
          id: (p) => p.items.map((i) => i.id).join(),
          card: (p) => _DuplicateCard(pair: p),
        ),
        if (found.total > found.pairs.length)
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.only(top: 16),
              child: Text(
                'And ${found.total - found.pairs.length} more, once these are sorted.',
                style: context.text.bodyMedium,
              ),
            ),
          ),
      ],
    );
  }
}

class _DuplicateCard extends ConsumerWidget {
  const _DuplicateCard({required this.pair});
  final DuplicatePair pair;

  Future<void> _keep(BuildContext context, ItemCard keep, ItemCard other) async {
    // The card may have scrolled away by the time the server answers, so go through the container.
    final container = ProviderScope.containerOf(context);
    final ok = await confirm(
      context,
      title: 'Merge these two items?',
      message:
          '"${keep.title}" stays, with the listings and photos of both. The other one is removed. You can\'t undo this.',
      action: 'Merge',
      destructive: true,
    );
    if (!ok) return;
    await container
        .read(apiProvider)
        .items
        .mergeItems(
          id: keep.id,
          body: MergeItemsRequest(otherId: other.id),
        );
    refreshInventory(container.invalidate);
    if (context.mounted) showMessage(context, 'Merged into "${keep.title}".');
  }

  Future<void> _apart(BuildContext context) async {
    final container = ProviderScope.containerOf(context);
    await container
        .read(apiProvider)
        .items
        .dismissDuplicate(
          body: DismissDuplicateRequest(itemId: pair.items.first.id, otherId: pair.items.last.id),
        );
    refreshInventory(container.invalidate);
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final [a, b] = pair.items;
    return Card(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 14, 16, 0),
            child: Text(switch ((
              pair.reasons.contains(DuplicateReason.photo),
              pair.reasons.contains(DuplicateReason.title),
            )) {
              (true, true) => 'Same photo, title and price',
              (true, _) => 'Same photo',
              _ => 'Same title and price',
            }, style: context.text.labelLarge),
          ),
          for (final (item, other) in [(a, b), (b, a)]) ...[
            Padding(
              padding: const EdgeInsets.all(16),
              child: _Beside(
                summary: _Summary(
                  photoUrl: item.coverPhotoUrl,
                  size: 72,
                  title: item.title,
                  titleStyle: context.text.bodyLarge?.copyWith(fontWeight: FontWeight.w600, height: 1.25),
                  lines: [
                    Text(
                      [
                        money(item.priceCents, item.currency),
                        if (item.size != null) 'size ${item.size}',
                        if (item.sku != null) 'SKU ${item.sku}',
                      ].join(', '),
                      style: context.text.bodySmall,
                    ),
                    Text(
                      [
                        if (item.status == ItemStatus.draft) 'Draft',
                        item.listedOn.isEmpty
                            ? 'Not listed anywhere'
                            : 'On ${item.listedOn.map(ref.watch(marketsProvider).name).join(' and ')}',
                        'added ${shortDate(item.createdAt)}',
                      ].join(', '),
                      style: context.text.bodySmall,
                    ),
                  ],
                  trailing: IconButton(
                    tooltip: 'Open item',
                    icon: const Icon(Icons.chevron_right),
                    onPressed: () => context.push('/items/${item.id}'),
                  ),
                ),
                button: AsyncButton(
                  label: 'Keep this one',
                  kind: ButtonKind.outlined,
                  onPressed: () => _keep(context, item, other),
                ),
              ),
            ),
            const Divider(),
          ],
          Padding(
            padding: const EdgeInsets.all(12),
            child: Align(
              alignment: Alignment.centerLeft,
              child: AsyncButton(
                label: "They're different items",
                kind: ButtonKind.text,
                onPressed: () => _apart(context),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// A button next to what it is about, or below it on a phone.
class _Beside extends StatelessWidget {
  const _Beside({required this.summary, required this.button});
  final Widget summary;
  final Widget button;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (_, box) => box.maxWidth < 520
        ? Column(crossAxisAlignment: CrossAxisAlignment.start, spacing: 12, children: [summary, button])
        : Row(
            spacing: 16,
            children: [
              Expanded(child: summary),
              button,
            ],
          ),
  );
}

class _ReviewCard extends ConsumerWidget {
  const _ReviewCard({required this.entry});
  final ReviewEntry entry;

  Future<void> _link(BuildContext context, String itemId, String title) async {
    // The card may have scrolled away by the time the server answers, so go through the container.
    final container = ProviderScope.containerOf(context);
    await container
        .read(apiProvider)
        .listings
        .linkListing(
          id: entry.id,
          body: LinkListingRequest(itemId: itemId),
        );
    refreshInventory(container.invalidate);
    if (context.mounted) showMessage(context, 'Linked to "$title".');
  }

  Future<void> _createItem(BuildContext context) async {
    final container = ProviderScope.containerOf(context);
    final created = await container.read(apiProvider).listings.createItemFromListing(id: entry.id);
    refreshInventory(container.invalidate);
    if (context.mounted) showMessage(context, 'Added "${created.item.title}".');
  }

  Future<void> _ignore(BuildContext context) async {
    // The card is gone by the time someone presses Undo, so go through the container.
    final container = ProviderScope.containerOf(context);
    final api = container.read(apiProvider);
    await api.listings.ignoreListing(id: entry.id);
    refreshInventory(container.invalidate);
    if (!context.mounted) return;
    showMessage(
      context,
      'Ignored. OpenVend will leave it alone.',
      action: SnackBarAction(
        label: 'Undo',
        onPressed: () async {
          await api.listings.unlinkListing(id: entry.id);
          refreshInventory(container.invalidate);
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final candidates = entry.candidates;
    return Card(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.all(16),
            child: _Summary(
              photoUrl: entry.photoUrl,
              size: 88,
              title: entry.title,
              lines: [
                Wrap(
                  spacing: 12,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(
                      money(entry.priceCents, entry.currency),
                      style: priceStyle.copyWith(fontSize: 16, color: context.colors.onSurface),
                    ),
                    StatusDot.listing(context, entry.status, entry.delistRequestedAt),
                    Text('on ${ref.watch(marketsProvider).name(entry.marketplace)}', style: context.text.bodyMedium),
                  ],
                ),
                if (entry.sku != null) Text('SKU ${entry.sku}', style: context.text.bodySmall),
              ],
              trailing: entry.url == null
                  ? null
                  : IconButton(
                      tooltip: 'Open on ${ref.watch(marketsProvider).name(entry.marketplace)}',
                      icon: const Icon(Icons.open_in_new, size: 20),
                      onPressed: () => launchUrl(Uri.parse(entry.url!)),
                    ),
            ),
          ),
          for (final c in candidates) ...[
            const Divider(),
            ColoredBox(
              color: context.colors.primaryContainer.withValues(alpha: 0.35),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
                child: _Candidate(candidate: c, onLink: () => _link(context, c.item.id, c.item.title)),
              ),
            ),
          ],
          const Divider(),
          Padding(
            padding: const EdgeInsets.all(12),
            child: Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                AsyncButton(
                  label: candidates.isEmpty ? 'Add as new item' : 'None of these: new item',
                  kind: candidates.isEmpty ? ButtonKind.filled : ButtonKind.outlined,
                  onPressed: () => _createItem(context),
                ),
                AsyncButton(
                  label: 'Choose another item',
                  kind: ButtonKind.outlined,
                  onPressed: () async {
                    final item = await showDialog<ItemSummary>(
                      context: context,
                      builder: (_) => ItemPicker(initialText: entry.title.split(' ').take(2).join(' ')),
                    );
                    if (item != null && context.mounted) await _link(context, item.id, item.title);
                  },
                ),
                AsyncButton(label: 'Ignore', kind: ButtonKind.text, onPressed: () => _ignore(context)),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _Candidate extends StatelessWidget {
  const _Candidate({required this.candidate, required this.onLink});
  final ReviewCandidate candidate;
  final Future<void> Function() onLink;

  @override
  Widget build(BuildContext context) {
    final item = candidate.item;
    final strength = candidate.score >= 0.8 ? 'Likely the same' : 'Could be the same';
    final button = AsyncButton(label: 'Same item: link', onPressed: onLink);
    final summary = _Summary(
      photoUrl: candidate.coverPhotoUrl,
      size: 56,
      title: item.title,
      titleStyle: context.text.bodyLarge?.copyWith(fontWeight: FontWeight.w600, height: 1.25),
      lines: [
        Text(
          [
            strength,
            money(item.priceCents, item.currency),
            if (item.sku != null) 'SKU ${item.sku}',
            itemStatusLabel(item.status).toLowerCase(),
          ].join(', '),
          style: context.text.bodySmall,
        ),
      ],
    );
    return _Beside(summary: summary, button: button);
  }
}

class _Summary extends StatelessWidget {
  const _Summary({
    required this.photoUrl,
    required this.size,
    required this.title,
    required this.lines,
    this.titleStyle,
    this.trailing,
  });
  final String? photoUrl;
  final double size;
  final String title;
  final TextStyle? titleStyle;
  final List<Widget> lines;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) => Row(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      ClipRRect(
        borderRadius: BorderRadius.circular(8),
        child: SizedBox.square(
          dimension: size,
          child: PhotoView(photoUrl, thumbnail: size),
        ),
      ),
      const SizedBox(width: 14),
      Expanded(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 5,
          children: [
            Text(title, style: titleStyle ?? context.text.titleMedium?.copyWith(height: 1.25)),
            ...lines,
          ],
        ),
      ),
      ?trailing,
    ],
  );
}

class _IgnoredList extends ConsumerWidget {
  const _IgnoredList();

  @override
  Widget build(BuildContext context, WidgetRef ref) => AsyncView(
    value: ref.watch(ignoredListingsProvider),
    onRetry: () => ref.invalidate(ignoredListingsProvider),
    builder: (listings) => listings.isEmpty
        ? const EmptyState(
            icon: Icons.visibility_off_outlined,
            title: 'Nothing ignored',
            message: 'Listings you ignore are kept here.',
          )
        : RowsCard(
            children: [
              for (final l in listings)
                ListTile(
                  title: Text(l.title),
                  subtitle: Text(
                    '${ref.watch(marketsProvider).name(l.marketplace)}, ${money(l.priceCents, l.currency)}',
                  ),
                  trailing: AsyncButton(
                    label: 'Review again',
                    kind: ButtonKind.text,
                    onPressed: () async {
                      await ref.read(apiProvider).listings.unlinkListing(id: l.id);
                      refreshInventory(ref.invalidate);
                    },
                  ),
                ),
            ],
          ),
  );
}

/// Search the inventory and pick one item.
class ItemPicker extends ConsumerStatefulWidget {
  const ItemPicker({super.key, this.initialText = ''});
  final String initialText;

  @override
  ConsumerState<ItemPicker> createState() => _ItemPickerState();
}

class _ItemPickerState extends ConsumerState<ItemPicker> {
  late final _controller = TextEditingController(text: widget.initialText);
  late String _text = widget.initialText;
  Timer? _debounce;

  @override
  void dispose() {
    _debounce?.cancel();
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final query = (status: null, text: _text, tag: null, filters: noFilters, sort: null);
    return AlertDialog(
      title: const Text('Choose the item'),
      content: SizedBox(
        width: 440,
        height: 420,
        child: Column(
          children: [
            const SizedBox(height: 4),
            TextField(
              controller: _controller,
              autofocus: true,
              decoration: const InputDecoration(
                labelText: 'Search title, SKU, brand or tag',
                prefixIcon: Icon(Icons.search),
              ),
              onChanged: (v) {
                _debounce?.cancel();
                _debounce = Timer(const Duration(milliseconds: 250), () => setState(() => _text = v.trim()));
              },
            ),
            const SizedBox(height: 8),
            Expanded(
              child: AsyncView(
                value: ref.watch(itemsProvider(query)),
                onRetry: () => ref.invalidate(itemsProvider(query)),
                builder: (page) => page.items.isEmpty
                    ? const Center(child: Text('No item matches.'))
                    : ListView(
                        children: [
                          for (final item in page.items)
                            ListTile(
                              contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                              leading: ClipRRect(
                                borderRadius: BorderRadius.circular(6),
                                child: SizedBox.square(
                                  dimension: 44,
                                  child: PhotoView(item.coverPhotoUrl, thumbnail: 44),
                                ),
                              ),
                              title: Text(item.title, maxLines: 2, overflow: TextOverflow.ellipsis),
                              subtitle: Text(
                                '${money(item.priceCents, item.currency)}, ${itemStatusLabel(item.status).toLowerCase()}',
                              ),
                              onTap: () => Navigator.pop(context, item),
                            ),
                        ],
                      ),
              ),
            ),
          ],
        ),
      ),
      actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel'))],
    );
  }
}
