import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../bulk/selection.dart';
import '../core/api.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../theme.dart';
import '../widgets/photo_view.dart';
import '../widgets/round_tick.dart';
import '../widgets/stickers.dart';

const _photo = 72.0;
const _titleStyle = TextStyle(fontSize: 16, height: 1.25, fontWeight: FontWeight.w500);

String _title(ItemSummary item) => item.quantity > 1 ? '${item.title} (${item.quantity})' : item.title;

/// What every way to show an item has in common: a tap opens it, holding it starts selecting, and
/// while someone is selecting a tap ticks it.
abstract class _Tile extends ConsumerStatefulWidget {
  const _Tile({super.key, required this.item});
  final ItemSummary item;
}

abstract class _TileState<T extends _Tile> extends ConsumerState<T> {
  bool _pointedAt = false;

  /// Null while nobody is selecting.
  bool? get ticked => ref.watch(selectionProvider.select((s) => s?.has(widget.item.id)));
  void tick() => ref.read(selectionProvider.notifier).toggle(widget.item.id);

  Widget tappable({required bool? ticked, required Widget child}) => Semantics(
    checked: ticked,
    child: InkWell(
      onTap: ticked == null ? () => context.go('/items/${widget.item.id}') : tick,
      onLongPress: ticked == null ? tick : null,
      onHover: (over) => setState(() => _pointedAt = over),
      child: child,
    ),
  );

  /// For screen readers the whole tile is the tick box while someone is selecting.
  Widget tickBox(bool? ticked) => ExcludeSemantics(
    excluding: ticked != null,
    child: RoundTick(value: ticked ?? false, onChanged: (_) => tick(), label: 'Select ${widget.item.title}'),
  );
}

/// One line of the list: small photo, title, price and where it is up. As high as [height] says.
class ItemRow extends _Tile {
  const ItemRow({super.key, required super.item});

  /// Every row is equally high, so the list can jump anywhere. Room for two lines of title, in
  /// whatever size the person reads.
  static double height(BuildContext context) {
    final scaler = MediaQuery.textScalerOf(context);
    final text = scaler.scale(16) * 1.25 * 2 + 6 + scaler.scale(15) * 1.2 + 8;
    return (text > _photo ? text : _photo) + 17;
  }

  @override
  ConsumerState<ItemRow> createState() => _ItemRowState();
}

class _ItemRowState extends _TileState<ItemRow> {
  @override
  Widget build(BuildContext context) {
    final item = widget.item;
    final ticked = this.ticked;
    return Material(
      color: ticked ?? false ? context.colors.primaryContainer : Colors.transparent,
      child: tappable(
        ticked: ticked,
        child: _RowFrame(
          tick: ticked == null ? null : tickBox(ticked),
          photo: Stack(
            clipBehavior: Clip.none,
            fit: StackFit.expand,
            children: [
              ClipRRect(
                borderRadius: BorderRadius.circular(8),
                child: PhotoView(item.coverPhotoUrl, thumbnail: _photo),
              ),
              if (ticked == null && _pointedAt) Positioned(left: -6, top: -6, child: tickBox(ticked)),
            ],
          ),
          text: [
            Text(_title(item), maxLines: 2, overflow: TextOverflow.ellipsis, style: _titleStyle),
            const SizedBox(height: 6),
            LayoutBuilder(
              builder: (_, box) => Row(
                spacing: 10,
                children: [
                  // In a very large text size the price alone can be too wide.
                  ConstrainedBox(
                    constraints: BoxConstraints(maxWidth: box.maxWidth - 10),
                    child: FittedBox(
                      fit: BoxFit.scaleDown,
                      child: PriceTag(status: item.status, cents: item.priceCents, currency: item.currency),
                    ),
                  ),
                  Expanded(child: _ListedOn(item)),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Where the parts of a row go. The same for one that is still loading.
class _RowFrame extends StatelessWidget {
  const _RowFrame({required this.photo, required this.text, this.tick});
  final Widget? tick;
  final Widget photo;
  final List<Widget> text;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      border: Border(bottom: BorderSide(color: context.colors.outlineVariant)),
    ),
    child: Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(
        children: [
          if (tick case final tick?) SizedBox(width: 48, child: Center(child: tick)),
          SizedBox.square(dimension: _photo, child: photo),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: text,
            ),
          ),
        ],
      ),
    ),
  );
}

/// A large photo with the rest below it.
class ItemCard extends _Tile {
  const ItemCard({super.key, required super.item});

  static double height(BuildContext context, double width) {
    final scaler = MediaQuery.textScalerOf(context);
    return width + scaler.scale(14) * 1.25 * 2 + scaler.scale(12) * 1.5 + 26;
  }

  @override
  ConsumerState<ItemCard> createState() => _ItemCardState();
}

class _ItemCardState extends _TileState<ItemCard> {
  @override
  Widget build(BuildContext context) {
    final item = widget.item;
    final ticked = this.ticked;
    return Card(
      shape: ticked ?? false
          ? RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(12),
              side: BorderSide(color: context.colors.primary, width: 3),
            )
          : null,
      child: tappable(
        ticked: ticked,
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
                  if (ticked != null || _pointedAt) Positioned(left: 0, top: 0, child: tickBox(ticked)),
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
                      _title(item),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: context.text.bodyMedium?.copyWith(height: 1.25, fontWeight: FontWeight.w500),
                    ),
                    const Spacer(),
                    _ListedOn(item),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Holds the place of an item that is still loading.
class ItemPlaceholder extends StatelessWidget {
  const ItemPlaceholder({super.key, required this.asRow});
  final bool asRow;

  @override
  Widget build(BuildContext context) {
    Widget bar(double width, double height) => Container(
      width: width,
      height: height,
      decoration: BoxDecoration(color: context.colors.surfaceContainerHighest, borderRadius: BorderRadius.circular(6)),
    );
    return ExcludeSemantics(
      child: asRow
          ? _RowFrame(photo: bar(_photo, _photo), text: [bar(190, 14), const SizedBox(height: 12), bar(110, 14)])
          : Card(child: ColoredBox(color: context.colors.surfaceContainerHighest)),
    );
  }
}

/// Where an item is listed, on one line: a dot and a name for two marketplaces, and how many more.
class _ListedOn extends ConsumerWidget {
  const _ListedOn(this.item);
  final ItemSummary item;

  static const _named = 2;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final markets = ref.watch(marketsProvider);
    // What is up comes first, and of that, what someone is waiting for.
    final listings = [
      ...item.listings.where((l) => l.pending),
      ...item.listings.where((l) => isLive(l.status) && !l.pending),
      ...item.listings.where((l) => !isLive(l.status)),
    ];
    final more = listings.length - _named;
    InlineSpan dot(Color color) => WidgetSpan(
      alignment: PlaceholderAlignment.middle,
      child: Container(
        width: 7,
        height: 7,
        margin: const EdgeInsets.only(right: 5),
        decoration: BoxDecoration(color: color, shape: BoxShape.circle),
      ),
    );
    return Text.rich(
      TextSpan(
        children: [
          // A draft or a sold item isn't meant to be up.
          if (listings.isEmpty && item.status == ItemStatus.active) ...[
            dot(context.stickers.pending),
            const TextSpan(text: 'Not listed'),
          ],
          for (final (i, l) in listings.take(_named).indexed) ...[
            if (i > 0) const TextSpan(text: '   '),
            dot(StatusDot.listingColor(context, l.status, l.delistRequestedAt, pending: l.pending)),
            TextSpan(
              text: '${markets.name(l.marketplace)}${l.pending ? ', pending' : ''}',
              semanticsLabel:
                  '${markets.name(l.marketplace)}, ${listingStatusLabel(l.status, l.delistRequestedAt, pending: l.pending).toLowerCase()}',
            ),
          ],
          if (more > 0) TextSpan(text: '   +$more', semanticsLabel: ', and $more more'),
        ],
      ),
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: context.text.bodySmall,
    );
  }
}
