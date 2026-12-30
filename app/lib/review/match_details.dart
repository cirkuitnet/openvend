import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/marketplaces.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/photo_view.dart';
import '../widgets/photo_viewer.dart';
import '../widgets/states.dart';
import 'item_picker.dart';
import 'match_actions.dart';
import 'match_row.dart';

/// Both sides larger, the other items it may be, and everything else one can do with it.
/// [context] is the page's: it outlives the dialog, for the message after it.
Future<void> showMatchDetails(BuildContext context, Match match) {
  final page = Navigator.of(context).context;
  return showDialog<void>(
    context: context,
    builder: (_) => _MatchDetails(match: match, page: page),
  );
}

class _MatchDetails extends ConsumerStatefulWidget {
  const _MatchDetails({required this.match, required this.page});
  final Match match;
  final BuildContext page;

  @override
  ConsumerState<_MatchDetails> createState() => _MatchDetailsState();
}

class _MatchDetailsState extends ConsumerState<_MatchDetails> {
  late MatchSide? _item = widget.match.items.firstOrNull;

  /// Closes the dialog once [action] worked. If not, the button says why and the dialog stays.
  Future<void> _do(Future<void> Function(BuildContext page) action) async {
    await action(widget.page);
    if (mounted) Navigator.pop(context);
  }

  Future<void> _choose() async {
    final from = widget.match.from;
    final item = await showDialog<ItemSummary>(
      context: context,
      builder: (_) => ItemPicker(initialText: from.title.split(' ').take(2).join(' ')),
    );
    if (item == null || !mounted) return;
    await attempt(context, () => _do((page) => linkMatches(page, [(from: from, itemId: item.id)])));
  }

  /// Both, to go back and forth between them.
  Future<void> _openPhotos(MatchSide first, Pinch? pinch) {
    final isListing = widget.match.from.kind == MatchKind.listing;
    final sides = [widget.match.from, ?_item].where((s) => s.photoUrl != null).toList();
    return showPhotos(context, pinch: pinch, [
      for (final s in sides)
        (
          url: s.photoUrl,
          bytes: null,
          label: 'Photo of ${s.title}',
          name: !isListing
              ? s.title
              : s.kind == MatchKind.listing
              ? 'Listing'
              : 'Your item',
        ),
    ], start: sides.indexOf(first));
  }

  @override
  Widget build(BuildContext context) {
    final from = widget.match.from;
    final item = _item;
    final isListing = from.kind == MatchKind.listing;
    final others = widget.match.items.where((i) => i != item);
    return AlertDialog(
      titlePadding: const EdgeInsets.fromLTRB(24, 16, 12, 8),
      title: Row(
        children: [
          Expanded(child: Text(item == null ? 'No match' : 'Same item?')),
          if (isListing)
            PopupMenuButton<Future<void> Function()>(
              tooltip: 'More',
              onSelected: (action) => action(),
              itemBuilder: (_) => [
                PopupMenuItem(value: _choose, child: const Text('Choose another item')),
                if (item != null)
                  PopupMenuItem(
                    value: () => attempt(context, () => _do((page) => separateMatch(page, from, null))),
                    child: const Text('Add as a new item'),
                  ),
                PopupMenuItem(
                  value: () => attempt(context, () => _do((page) => ignoreListing(page, from.id))),
                  child: const Text('Ignore'),
                ),
              ],
            ),
          IconButton(tooltip: 'Close', icon: const Icon(Icons.close), onPressed: () => Navigator.pop(context)),
        ],
      ),
      scrollable: true,
      content: SizedBox(
        width: 520,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              spacing: 16,
              children: [
                for (final (side, other) in [(from, item), if (item != null) (item, from)])
                  Expanded(
                    child: _Side(
                      side,
                      onOpenPhoto: side.photoUrl == null ? null : (pinch) => _openPhotos(side, pinch),
                      onKeep: isListing || other == null
                          ? null
                          : () => _do((page) => linkMatches(page, [(from: other, itemId: side.id)])),
                    ),
                  ),
                if (item == null) const Spacer(),
              ],
            ),
            if (!isListing)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Text(
                  "The one you keep takes over the other's listings and photos. This can't be undone.",
                  style: context.text.bodySmall,
                ),
              ),
            if (others.isNotEmpty) ...[
              const SizedBox(height: 20),
              Text('Or one of these', style: context.text.labelLarge),
              for (final o in others)
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: ClipRRect(
                    borderRadius: BorderRadius.circular(6),
                    child: SizedBox.square(dimension: 44, child: PhotoView(o.photoUrl, thumbnail: 44)),
                  ),
                  title: Text(o.title, maxLines: 2, overflow: TextOverflow.ellipsis),
                  subtitle: Text(whereListed(o, ref.watch(marketsProvider))),
                  onTap: () => setState(() => _item = o),
                ),
            ],
          ],
        ),
      ),
      actions: [
        if (item == null)
          AsyncButton(label: 'Add as a new item', onPressed: () => _do((page) => separateMatch(page, from, null)))
        else ...[
          AsyncButton(
            label: 'Different',
            kind: ButtonKind.outlined,
            onPressed: () => _do((page) => separateMatch(page, from, item.id)),
          ),
          if (isListing)
            AsyncButton(
              label: 'Link',
              onPressed: () => _do((page) => linkMatches(page, [(from: from, itemId: item.id)])),
            ),
        ],
      ],
    );
  }
}

class _Side extends ConsumerWidget {
  const _Side(this.side, {this.onOpenPhoto, this.onKeep});
  final MatchSide side;
  final Future<void> Function(Pinch? pinch)? onOpenPhoto;

  /// For two items: this one stays.
  final Future<void> Function()? onKeep;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final markets = ref.watch(marketsProvider);
    final small = context.text.bodySmall;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: 4,
      children: [
        ClipRRect(
          borderRadius: BorderRadius.circular(8),
          child: AspectRatio(
            aspectRatio: 1,
            child: switch (onOpenPhoto) {
              final open? => OpensPhotos(
                label: 'Photo of ${side.title}',
                small: true,
                onOpen: open,
                child: PhotoView(side.photoUrl, thumbnail: 252),
              ),
              null => const PhotoView(null),
            },
          ),
        ),
        const SizedBox(height: 4),
        Text(side.title, style: context.text.bodyLarge?.copyWith(fontWeight: FontWeight.w600, height: 1.25)),
        Text(whereListed(side, markets), style: small),
        if (side.size != null || side.sku != null)
          Text(
            [if (side.size != null) 'Size ${side.size}', if (side.sku != null) 'SKU ${side.sku}'].join(' · '),
            style: small,
          ),
        if (side.kind == MatchKind.item)
          _Open('Open item', () {
            Navigator.pop(context);
            context.push('/items/${side.id}');
          })
        else
          for (final l in side.listings)
            if (l.url != null) _Open('Open on ${markets.name(l.marketplace)}', () => launchUrl(Uri.parse(l.url!))),
        if (onKeep != null) AsyncButton(label: 'Keep this one', kind: ButtonKind.outlined, onPressed: onKeep),
      ],
    );
  }
}

class _Open extends StatelessWidget {
  const _Open(this.label, this.onPressed);
  final String label;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => TextButton(
    style: TextButton.styleFrom(padding: EdgeInsets.zero, alignment: Alignment.centerLeft),
    onPressed: onPressed,
    child: Text(label),
  );
}
