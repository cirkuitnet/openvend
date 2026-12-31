import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/format.dart';
import '../theme.dart';

/// A price tag: pointed at one end, with a hole for the string. Its color is the item's
/// status: yellow for sale, red sold, gray for drafts and archived items.
class PriceTag extends StatelessWidget {
  const PriceTag({super.key, required this.status, required this.cents, required this.currency, this.large = false});
  final ItemStatus status;
  final int? cents;
  final String currency;
  final bool large;

  @override
  Widget build(BuildContext context) {
    final s = context.stickers;
    final (background, foreground) = switch (status) {
      ItemStatus.active => (s.price, s.onPrice),
      ItemStatus.sold => (s.sold, s.onSold),
      _ => (s.idle, s.onIdle),
    };
    final prefix = switch (status) {
      ItemStatus.active => '',
      ItemStatus.sold => 'Sold ',
      _ => '${itemStatusLabel(status)} ',
    };
    final price = cents == null ? (status == ItemStatus.active ? 'No price' : '') : money(cents, currency);
    final size = large ? 24.0 : 15.0;
    return CustomPaint(
      painter: _TagPainter(background, context.colors.surfaceContainerLowest),
      child: Padding(
        padding: large ? const EdgeInsets.fromLTRB(34, 7, 14, 7) : const EdgeInsets.fromLTRB(22, 4, 9, 4),
        child: Text(
          '$prefix$price'.trim(),
          style: priceStyle.copyWith(fontSize: size, height: 1.2, color: foreground),
        ),
      ),
    );
  }
}

class _TagPainter extends CustomPainter {
  _TagPainter(this.color, this.hole);
  final Color color;
  final Color hole;

  @override
  void paint(Canvas canvas, Size size) {
    final h = size.height;
    final slant = h * 0.36;
    final r = h * 0.14;
    final path = Path()
      ..moveTo(slant, 0)
      ..lineTo(size.width - r, 0)
      ..arcToPoint(Offset(size.width, r), radius: Radius.circular(r))
      ..lineTo(size.width, h - r)
      ..arcToPoint(Offset(size.width - r, h), radius: Radius.circular(r))
      ..lineTo(slant, h)
      ..lineTo(r * 0.5, h / 2 + slant * 0.55)
      ..quadraticBezierTo(0, h / 2, r * 0.5, h / 2 - slant * 0.55)
      ..close();
    canvas
      ..drawPath(path, Paint()..color = color)
      ..drawCircle(Offset(slant + h * 0.12, h / 2), h * 0.11, Paint()..color = hole);
  }

  @override
  bool shouldRepaint(_TagPainter old) => old.color != color || old.hole != hole;
}

/// "● Live": a dot and a word, so the color is never the only cue.
class StatusDot extends StatelessWidget {
  const StatusDot({super.key, required this.color, required this.label});
  final Color color;
  final String label;

  factory StatusDot.listing(BuildContext context, Listing l) => StatusDot(
    color: listingColor(context, l.status, l.delistRequestedAt, pending: l.pending),
    label: listingStatusLabel(l.status, l.delistRequestedAt, pending: l.pending),
  );

  static Color listingColor(
    BuildContext context,
    ListingStatus status,
    DateTime? delistRequestedAt, {
    required bool pending,
  }) {
    if (delistRequestedAt != null || pending) return context.stickers.pending;
    return switch (status) {
      ListingStatus.active => context.stickers.live,
      ListingStatus.sold => context.stickers.sold,
      _ => context.colors.outline,
    };
  }

  @override
  Widget build(BuildContext context) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      Container(
        width: 8,
        height: 8,
        decoration: BoxDecoration(color: color, shape: BoxShape.circle),
      ),
      const SizedBox(width: 6),
      Flexible(child: Text(label, style: context.text.labelLarge)),
    ],
  );
}
