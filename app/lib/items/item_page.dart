import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../bulk/renew.dart';
import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../marketplaces/fill_in.dart';
import '../theme.dart';
import '../to_fix/check_dialog.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/market_logo.dart';
import '../widgets/page.dart';
import '../widgets/photo_view.dart';
import '../widgets/photo_viewer.dart';
import '../widgets/poll.dart';
import '../widgets/states.dart';
import '../widgets/stickers.dart';
import 'sold_dialog.dart';
import 'tags_dialogs.dart';

class ItemPageView extends ConsumerStatefulWidget {
  const ItemPageView({super.key, required this.id});
  final String id;

  @override
  ConsumerState<ItemPageView> createState() => _ItemPageViewState();
}

class _ItemPageViewState extends ConsumerState<ItemPageView> {
  /// So the photos stay where they were when the page around them is laid out in another way.
  final _photos = GlobalKey();

  @override
  Widget build(BuildContext context) {
    final id = widget.id;
    final item = ref.watch(itemProvider(id));
    final loaded = item.value;
    if (loaded == null) {
      return Scaffold(
        appBar: AppBar(),
        body: AsyncView(
          value: item,
          onRetry: () => ref.invalidate(itemProvider(id)),
          builder: (_) => const SizedBox.shrink(),
        ),
      );
    }
    // It went up while someone was looking.
    ref.listen(itemProvider(id), (before, now) {
      if (before?.value case final before? when before.listings.length != now.value?.listings.length) {
        ref.invalidate(itemsProvider);
      }
    });
    final soon = loaded.marketplaces.any((m) => m.posting || m.waitsFor == WaitReason.next);
    if (!soon) return _ItemView(loaded, photosKey: _photos);
    return Poll(
      every: const Duration(seconds: 3),
      onTick: () => ref.invalidate(itemProvider(id)),
      child: _ItemView(loaded, photosKey: _photos),
    );
  }
}

class _ItemView extends ConsumerWidget {
  const _ItemView(this.item, {required this.photosKey});
  final GlobalKey photosKey;
  final ItemDetail item;

  Future<void> _markSold(BuildContext context, WidgetRef ref) async {
    final result = await showDialog<SoldResult>(
      context: context,
      builder: (_) => SoldDialog(item: item),
    );
    if (result == null || !context.mounted) return;
    refreshInventory(ref.invalidate);
    showMessage(context, switch ((result.itemSoldOut, result.delistJobs)) {
      (false, _) => 'Sale recorded.',
      (true, 0) => 'Marked sold.',
      (true, final n) => 'Marked sold. Taking down ${plural(n, 'listing')}.',
    });
  }

  Future<void> _editTags(BuildContext context, WidgetRef ref) async {
    final saved = await showDialog<bool>(
      context: context,
      builder: (_) => ItemTagsDialog(item: item),
    );
    if (saved ?? false) refreshInventory(ref.invalidate);
  }

  Future<void> _takeDown(BuildContext context, WidgetRef ref, {Listing? only}) async {
    final where = only == null ? 'everywhere it is live' : ref.read(marketsProvider).name(only.marketplace);
    final ok = await confirm(
      context,
      title: 'Take this listing down?',
      message: 'Buyers no longer see "${item.title}" on $where. The item stays in your inventory.',
      action: 'Take down',
      destructive: true,
    );
    if (!ok || !context.mounted) return;
    await attempt(context, () async {
      final r = await ref
          .read(apiProvider)
          .items
          .delistItem(
            id: item.id,
            body: DelistItemRequest(listingIds: only == null ? null : [only.id]),
          );
      refreshInventory(ref.invalidate);
      if (context.mounted) {
        showMessage(
          context,
          r.delistJobs == 0
              ? 'Take it down there yourself. Alerts has the link.'
              : 'Taking down ${plural(r.delistJobs, 'listing')}.',
        );
      }
    });
  }

  Future<void> _makeAvailable(BuildContext context, WidgetRef ref, Sale sale) async {
    final ok = await confirm(
      context,
      title: 'Make it available again?',
      message:
          'Use this when the buyer never paid or backed out. OpenVend puts "${item.title}" back on '
          'sale and stops any takedowns that haven\'t happened yet.'
          '${sale.marketplace == null ? '' : ' Cancel the order on ${ref.read(marketsProvider).name(sale.marketplace)} too.'}',
      action: 'Make available',
    );
    if (!ok || !context.mounted) return;
    await attempt(context, () async {
      final r = await ref.read(apiProvider).items.cancelSale(id: sale.id);
      refreshInventory(ref.invalidate);
      if (!context.mounted) return;
      final markets = ref.read(marketsProvider);
      final where = {for (final l in r.relistOn.where((l) => !l.byHand)) markets.name(l.marketplace)}.join(', ');
      final maybe = {for (final l in r.relistOn.where((l) => l.byHand)) markets.name(l.marketplace)}.join(', ');
      showMessage(
        context,
        !r.cancelled
            ? 'That sale was already cancelled.'
            : !r.itemAvailable
            ? 'Sale cancelled. Nothing was left to put back, so the item stays sold.'
            : 'Available again.'
                  '${where.isEmpty ? '' : ' Relist it on $where.'}'
                  '${maybe.isEmpty ? '' : ' If you took it down from $maybe, put it back up.'}',
      );
    });
  }

  Future<void> _setHandedOver(BuildContext context, WidgetRef ref, Sale sale) => attempt(context, () async {
    await ref
        .read(apiProvider)
        .sales
        .setSaleHandedOver(
          id: sale.id,
          body: SetSaleHandedOverRequest(handedOver: sale.handedOverAt == null),
        );
    refreshInventory(ref.invalidate);
  });

  Future<void> _setStatus(BuildContext context, WidgetRef ref, ItemStatus status, String message) =>
      attempt(context, () async {
        await ref
            .read(apiProvider)
            .items
            .updateItem(
              id: item.id,
              body: ItemPatch(status: status),
            );
        refreshInventory(ref.invalidate);
        if (context.mounted) showMessage(context, message);
      });

  Future<void> _delete(BuildContext context, WidgetRef ref) async {
    final live = item.listings.where((l) => isLive(l.status)).length;
    final ok = await confirm(
      context,
      title: 'Delete this item?',
      message:
          'This removes "${item.title}" and its photos for good.'
          '${live > 0 ? ' Its ${plural(live, 'live listing')} stays up and goes back to Review.' : ''}',
      action: 'Delete item',
      destructive: true,
    );
    if (!ok || !context.mounted) return;
    final done = await attempt(context, () => ref.read(apiProvider).items.deleteItem(id: item.id));
    if (!done || !context.mounted) return;
    context.go('/items');
    ref
      ..invalidate(refreshedProvider)
      ..invalidate(statsProvider)
      ..invalidate(itemsProvider)
      ..invalidate(tagsProvider)
      ..invalidate(matchesProvider);
    showMessage(context, 'Item deleted.');
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final hasLive = item.listings.any((l) => isLive(l.status) && l.delistRequestedAt == null);
    final sellable = item.status == ItemStatus.active || item.status == ItemStatus.draft;
    // Where it is meant to go but isn't yet, or could go.
    final planned = item.marketplaces.where(
      (m) => switch (m.state) {
        ItemMarketplaceState.listed || ItemMarketplaceState.wasListed => false,
        ItemMarketplaceState.off => m.canListNow,
        ItemMarketplaceState.notForSale => m.enabled && item.status == ItemStatus.draft,
        _ => m.enabled,
      },
    );
    final gallery = _Gallery(key: photosKey, photos: item.photos, title: item.title);
    final details = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(header: true, child: SelectableText(item.title, style: context.text.headlineSmall)),
        const SizedBox(height: 14),
        Align(
          alignment: Alignment.centerLeft,
          child: PriceTag(status: item.status, cents: item.priceCents, currency: item.currency, large: true),
        ),
        const SizedBox(height: 20),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            if (sellable) FilledButton(onPressed: () => _markSold(context, ref), child: const Text('Mark sold')),
            OutlinedButton(onPressed: () => context.go('/items/${item.id}/edit'), child: const Text('Edit')),
          ],
        ),
        const SizedBox(height: 20),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            for (final tag in item.tags)
              ActionChip(
                label: Text(tag),
                tooltip: 'Show items tagged $tag',
                onPressed: () {
                  ref.read(itemsQueryProvider.notifier).showTag(tag);
                  context.go('/items');
                },
              ),
            ActionChip(
              avatar: Icon(item.tags.isEmpty ? Icons.add : Icons.edit_outlined, size: 18),
              label: Text(item.tags.isEmpty ? 'Add tags' : 'Edit tags'),
              onPressed: () => _editTags(context, ref),
            ),
          ],
        ),
        const SectionTitle('Listings'),
        if (item.listings.isEmpty && planned.isEmpty)
          Text(
            'Not listed on a connected marketplace. When an import finds it, link it under Review.',
            style: context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant),
          )
        else
          RowsCard(
            children: [
              for (final l in item.listings)
                _ListingRow(
                  listing: l,
                  onTakeDown: () => _takeDown(context, ref, only: l),
                  onUnlink: () => attempt(context, () async {
                    await ref.read(apiProvider).listings.unlinkListing(id: l.id);
                    refreshInventory(ref.invalidate);
                    if (context.mounted) showMessage(context, 'Unlinked. The listing is back in Review.');
                  }),
                ),
              for (final m in planned) _PlannedRow(item: item, choice: m),
            ],
          ),
        if (item.sales.isNotEmpty) ...[
          const SectionTitle('Sales'),
          RowsCard(
            children: [
              for (final s in item.sales)
                _SaleRow(
                  s,
                  onMakeAvailable: () => _makeAvailable(context, ref, s),
                  onHandedOver: () => _setHandedOver(context, ref, s),
                ),
            ],
          ),
        ],
        const SectionTitle('Details'),
        _Facts(item),
        if (item.description.isNotEmpty) ...[
          const SectionTitle('Description'),
          SelectableText(item.description, style: context.text.bodyMedium),
        ],
        if (item.notes.isNotEmpty) ...[
          const SectionTitle('Private notes'),
          SelectableText(item.notes, style: context.text.bodyMedium),
        ],
      ],
    );

    return Scaffold(
      appBar: AppBar(
        actions: [
          MenuAnchor(
            builder: (_, menu, _) => IconButton(
              tooltip: 'More actions',
              icon: const Icon(Icons.more_vert),
              onPressed: () => menu.isOpen ? menu.close() : menu.open(),
            ),
            menuChildren: [
              if (hasLive)
                MenuItemButton(
                  leadingIcon: const Icon(Icons.remove_shopping_cart_outlined),
                  onPressed: () => _takeDown(context, ref),
                  child: const Text('Take down all listings'),
                ),
              if (item.status == ItemStatus.archived)
                MenuItemButton(
                  leadingIcon: const Icon(Icons.unarchive_outlined),
                  onPressed: () => _setStatus(context, ref, ItemStatus.active, 'Back to for sale.'),
                  child: const Text('Move back to for sale'),
                )
              else
                MenuItemButton(
                  leadingIcon: const Icon(Icons.archive_outlined),
                  onPressed: () => _setStatus(context, ref, ItemStatus.archived, 'Archived.'),
                  child: const Text('Archive'),
                ),
              MenuItemButton(
                leadingIcon: const Icon(Icons.delete_outline),
                onPressed: () => _delete(context, ref),
                child: const Text('Delete item'),
              ),
            ],
          ),
          SizedBox(width: context.isWide ? 24 : 4),
        ],
      ),
      body: SingleChildScrollView(
        padding: EdgeInsets.fromLTRB(context.isWide ? 32 : 16, 0, context.isWide ? 32 : 16, 64),
        child: context.isWide
            ? Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Flexible(
                    flex: 5,
                    child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 520), child: gallery),
                  ),
                  const SizedBox(width: 40),
                  Flexible(
                    flex: 6,
                    child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 620), child: details),
                  ),
                ],
              )
            : Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [gallery, const SizedBox(height: 20), details],
              ),
      ),
    );
  }
}

class _Gallery extends StatefulWidget {
  const _Gallery({super.key, required this.photos, required this.title});
  final List<Photo> photos;
  final String title;

  @override
  State<_Gallery> createState() => _GalleryState();
}

class _GalleryState extends State<_Gallery> {
  final _pages = PageController();
  int _index = 0;

  /// Two fingers opened the photo and are still on this one, which stays where it is.
  bool _pinching = false;

  @override
  void dispose() {
    _pages.dispose();
    super.dispose();
  }

  String _label(int i) => 'Photo ${i + 1} of ${widget.photos.length}: ${widget.title}';

  Future<void> _open(int index, [Pinch? pinch]) async {
    // Those still to be downloaded can't be opened.
    final photos = widget.photos;
    final shown = [
      for (final (i, p) in photos.indexed)
        if (p.url != null) i,
    ];
    if (pinch != null) setState(() => _pinching = true);
    await showPhotos(
      context,
      [for (final i in shown) (url: photos[i].url, bytes: null, label: _label(i), name: null)],
      pinch: pinch,
      start: shown.indexOf(index),
      onShown: (i) {
        // The item may have changed since.
        final now = mounted ? widget.photos.indexWhere((p) => p.id == photos[shown[i]].id) : -1;
        if (now >= 0) _pages.jumpToPage(now);
      },
    );
    if (mounted && _pinching) setState(() => _pinching = false);
  }

  Widget _photo(int i) {
    final url = widget.photos[i].url;
    final photo = ColoredBox(
      color: context.colors.surfaceContainerHighest,
      child: PhotoView(url, fit: BoxFit.contain, label: _label(i)),
    );
    if (url != null) return OpensPhotos(label: _label(i), onOpen: (pinch) => _open(i, pinch), child: photo);
    return Stack(
      fit: StackFit.expand,
      children: [
        photo,
        Align(
          alignment: const Alignment(0, 0.4),
          child: Text('Downloading from the marketplace', style: context.text.bodySmall),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final photos = widget.photos;
    final index = photos.isEmpty ? 0 : _index.clamp(0, photos.length - 1);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        AspectRatio(
          aspectRatio: 1,
          child: ClipRRect(
            borderRadius: BorderRadius.circular(12),
            child: photos.isEmpty
                ? const PhotoView(null)
                : PageView.builder(
                    controller: _pages,
                    physics: _pinching ? const NeverScrollableScrollPhysics() : null,
                    onPageChanged: (i) => setState(() => _index = i),
                    itemCount: photos.length,
                    itemBuilder: (_, i) => _photo(i),
                  ),
          ),
        ),
        if (photos.length > 1) ...[
          const SizedBox(height: 10),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final (i, p) in photos.indexed)
                Semantics(
                  button: true,
                  selected: i == index,
                  label: 'Show photo ${i + 1}',
                  hint: i == index && p.url != null ? 'Zoom in' : null,
                  child: InkWell(
                    borderRadius: BorderRadius.circular(8),
                    onTap: () => i == index && p.url != null ? _open(i) : _pages.jumpToPage(i),
                    child: Container(
                      width: 64,
                      height: 64,
                      padding: const EdgeInsets.all(2),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(width: 2, color: i == index ? context.colors.primary : Colors.transparent),
                      ),
                      child: ClipRRect(borderRadius: BorderRadius.circular(5), child: PhotoView(p.url, thumbnail: 64)),
                    ),
                  ),
                ),
            ],
          ),
        ],
      ],
    );
  }
}

class _ListingRow extends ConsumerWidget {
  const _ListingRow({required this.listing, required this.onTakeDown, required this.onUnlink});
  final Listing listing;
  final VoidCallback onTakeDown;
  final VoidCallback onUnlink;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final accounts = ref.watch(accountsProvider).value ?? const [];
    final name = ref.watch(marketsProvider).name(listing.marketplace);
    final account = accounts.where((a) => a.id == listing.accountId).firstOrNull;
    return ListTile(
      contentPadding: const EdgeInsets.fromLTRB(16, 4, 4, 4),
      horizontalTitleGap: 12,
      leading: MarketLogo(listing.marketplace),
      title: Text(account == null ? name : ref.watch(marketsProvider).fullAccount(account.marketplace, account.label)),
      subtitle: Padding(
        padding: const EdgeInsets.only(top: 4),
        child: Wrap(
          spacing: 14,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            StatusDot.listing(context, listing),
            Text(money(listing.priceCents, listing.currency)),
            if (isLive(listing.status))
              if (listing.renewRequestedAt != null)
                const Text('Waiting to be renewed')
              else if (listing.renewError case final error?)
                Text(error, style: TextStyle(color: context.colors.error))
              else if (listing.renewedAt case final at?)
                Text('Renewed ${shortDate(at)}'),
          ],
        ),
      ),
      trailing: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (listing.url != null)
            IconButton(
              tooltip: 'Open on $name',
              icon: const Icon(Icons.open_in_new, size: 20),
              onPressed: () => launchUrl(Uri.parse(listing.url!)),
            ),
          MenuAnchor(
            builder: (_, menu, _) => IconButton(
              tooltip: 'Listing actions',
              icon: const Icon(Icons.more_vert, size: 20),
              onPressed: () => menu.isOpen ? menu.close() : menu.open(),
            ),
            menuChildren: [
              if (isLive(listing.status) && listing.delistRequestedAt == null)
                MenuItemButton(onPressed: onTakeDown, child: const Text('Take down')),
              if (listing.status == ListingStatus.active &&
                  listing.delistRequestedAt == null &&
                  listing.renewRequestedAt == null &&
                  account?.renew != null)
                MenuItemButton(onPressed: () => renewListing(context, listing), child: const Text('Renew')),
              MenuItemButton(onPressed: onUnlink, child: const Text('Not this item: unlink')),
            ],
          ),
        ],
      ),
    );
  }
}

/// A marketplace the item isn't listed on yet, and what it waits for there.
class _PlannedRow extends ConsumerWidget {
  const _PlannedRow({required this.item, required this.choice});
  final ItemDetail item;
  final ItemMarketplace choice;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final markets = ref.watch(marketsProvider);
    final name = markets.name(choice.marketplace);
    final failed = choice.mayBeUp || choice.state == ItemMarketplaceState.failed;
    final (label, detail) = switch (choice.state) {
      _ when choice.mayBeUp => ('May already be up', choice.error),
      ItemMarketplaceState.needsPrice => ('Needs a price', null),
      ItemMarketplaceState.needsPhoto => (
        item.photos.any((p) => p.url != null) ? 'Needs a larger photo' : 'Needs a photo',
        null,
      ),
      ItemMarketplaceState.needsTitle => ('Needs a shorter title', null),
      ItemMarketplaceState.needsDescription => ('Needs a description', null),
      ItemMarketplaceState.needsDetails => ('Needs ${choice.missing.join(' and ')}', null),
      ItemMarketplaceState.copying => ('Waiting', 'Its description and photos are still being copied.'),
      ItemMarketplaceState.notForSale => ('Not for sale yet', null),
      ItemMarketplaceState.inReview => ('Waiting for you', 'It may be there already. Check it under Review.'),
      ItemMarketplaceState.failed => ("Couldn't be listed", choice.error),
      ItemMarketplaceState.off => ('Not listed', null),
      _ when choice.posting => ('Listing now', null),
      _ when choice.waitsFor == WaitReason.next => ('Up next', null),
      _ => ('Waiting to be listed', waitReason(choice, markets)),
    };
    // Something about the account comes first, on the marketplace itself.
    final settle = choice.state == ItemMarketplaceState.failed ? choice.accountUrl : null;
    final tryAgain = TextButton(
      onPressed: () => attempt(context, () async {
        await ref
            .read(apiProvider)
            .items
            .updateItem(
              id: item.id,
              body: ItemPatch(
                marketplaces: [
                  MarketplaceChoice(
                    accountId: choice.accountId,
                    enabled: true,
                    priceCents: (value: choice.ownPriceCents),
                  ),
                ],
              ),
            );
        refreshInventory(ref.invalidate);
        if (context.mounted) showMessage(context, 'OpenVend tries $name again.');
      }),
      child: const Text('Try again'),
    );
    return ListTile(
      contentPadding: const EdgeInsets.fromLTRB(16, 4, 4, 4),
      horizontalTitleGap: 12,
      leading: MarketLogo(choice.marketplace),
      title: Text(markets.fullAccount(choice.marketplace, choice.label)),
      subtitle: Padding(
        padding: const EdgeInsets.only(top: 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 4,
          children: [
            Wrap(
              spacing: 14,
              runSpacing: 4,
              children: [
                StatusDot(
                  color: failed
                      ? context.stickers.sold
                      : choice.state == ItemMarketplaceState.off
                      ? context.colors.outline
                      : context.stickers.pending,
                  label: label,
                ),
                if (choice.priceCents != null) Text(money(choice.priceCents, item.currency)),
              ],
            ),
            if (detail != null) Text(detail),
            if (settle != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    OutlinedButton.icon(
                      icon: const Icon(Icons.open_in_new, size: 18),
                      label: Text('Open $name'),
                      onPressed: () => launchUrl(Uri.parse(settle), mode: LaunchMode.externalApplication),
                    ),
                    tryAgain,
                  ],
                ),
              ),
          ],
        ),
      ),
      trailing: choice.mayBeUp
          ? TextButton(
              onPressed: () => checkListing(
                context,
                itemId: item.id,
                title: choice.ownTitle ?? item.title,
                accountId: choice.accountId,
                marketplace: choice.marketplace,
              ),
              child: const Text('Check'),
            )
          : choice.needsDetails && canFillIn(choice.marketplace)
          ? TextButton(
              onPressed: () => attempt(
                context,
                () => fillInDetails(
                  context,
                  itemId: item.id,
                  accountId: choice.accountId,
                  marketplace: choice.marketplace,
                ),
              ),
              child: const Text('Fill in'),
            )
          : failed
          ? (settle == null ? tryAgain : null)
          : choice.canListNow
          ? AsyncButton(
              label: 'List now',
              kind: ButtonKind.text,
              onPressed: () async {
                final now = await ref
                    .read(apiProvider)
                    .items
                    .listItemNow(
                      id: item.id,
                      body: ListItemNowRequest(accountId: choice.accountId),
                    );
                refreshInventory(ref.invalidate);
                if (!context.mounted || now.state != ItemMarketplaceState.waiting) return;
                showMessage(context, waitReason(now, markets) ?? 'Listing on $name.');
              },
            )
          : null,
    );
  }
}

class _SaleRow extends ConsumerWidget {
  const _SaleRow(this.sale, {required this.onMakeAvailable, required this.onHandedOver});
  final Sale sale;
  final VoidCallback onMakeAvailable;
  final VoidCallback onHandedOver;

  @override
  Widget build(BuildContext context, WidgetRef ref) => ListTile(
    title: Text(
      '${ref.watch(marketsProvider).name(sale.marketplace)}${sale.quantity > 1 ? ', ${sale.quantity} sold' : ''}'
      '${sale.cancelled ? ' (cancelled)' : ''}',
    ),
    subtitle: Text(
      [
        shortDate(sale.soldAt),
        if (!sale.cancelled) ...[
          if (sale.awaitingPayment) 'Awaiting payment',
          sale.handedOverAt == null ? 'To hand over' : 'Handed over',
        ],
      ].join(' · '),
    ),
    trailing: Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          sale.priceCents == null ? '' : money(sale.priceCents, sale.currency),
          style: priceStyle.copyWith(
            fontSize: 16,
            decoration: sale.cancelled ? TextDecoration.lineThrough : null,
            color: context.colors.onSurface,
          ),
        ),
        if (!sale.cancelled)
          PopupMenuButton<VoidCallback>(
            tooltip: 'More about this sale',
            onSelected: (action) => action(),
            itemBuilder: (_) => [
              PopupMenuItem(
                value: onHandedOver,
                child: Text(sale.handedOverAt == null ? 'Handed over' : 'Not handed over yet'),
              ),
              PopupMenuItem(value: onMakeAvailable, child: const Text('Make available again')),
            ],
          ),
      ],
    ),
  );
}

class _Facts extends StatelessWidget {
  const _Facts(this.item);
  final ItemDetail item;

  @override
  Widget build(BuildContext context) {
    final facts = <(String, String?)>[
      ('Quantity', '${item.quantity}'),
      ('SKU', item.sku),
      ('Brand', item.brand),
      ('Size', item.size),
      ('Condition', item.condition),
      ('Category', item.category),
      ('Paid', item.costCents == null ? null : money(item.costCents, item.currency)),
      ('Added', shortDate(item.createdAt)),
    ];
    return Column(
      children: [
        for (final (label, value) in facts)
          if (value != null && value.isNotEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 5),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: 110,
                    child: Text(
                      label,
                      style: context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant),
                    ),
                  ),
                  Expanded(child: SelectableText(value, style: context.text.bodyMedium)),
                ],
              ),
            ),
      ],
    );
  }
}
