import 'package:material_ui/material_ui.dart';

import '../theme.dart';

class Wordmark extends StatelessWidget {
  const Wordmark({super.key, this.size = 20});
  final double size;

  @override
  Widget build(BuildContext context) => Semantics(
    label: 'OpenVend',
    excludeSemantics: true,
    child: Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        CustomPaint(size: Size(size * 1.5, size), painter: _LogoPainter(context.stickers.price)),
        SizedBox(width: size * 0.45),
        Text(
          'OpenVend',
          style: TextStyle(
            fontSize: size,
            height: 1,
            fontWeight: FontWeight.w800,
            letterSpacing: -size * 0.025,
            color: context.colors.onSurface,
          ),
        ),
      ],
    ),
  );
}

/// A blank price tag.
class _LogoPainter extends CustomPainter {
  _LogoPainter(this.color);
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final h = size.height;
    final body = Path()
      ..moveTo(h * 0.45, 0)
      ..lineTo(size.width, 0)
      ..lineTo(size.width, h)
      ..lineTo(h * 0.45, h)
      ..lineTo(0, h / 2)
      ..close();
    canvas
      ..drawPath(body, Paint()..color = color)
      ..drawCircle(Offset(h * 0.52, h / 2), h * 0.13, Paint()..color = const Color(0xFF182117));
  }

  @override
  bool shouldRepaint(_LogoPainter old) => old.color != color;
}
