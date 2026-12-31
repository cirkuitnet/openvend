import 'package:material_ui/material_ui.dart';

import '../theme.dart';

/// A marketplace's logo, always next to its name. A new marketplace gets one with a file called
/// `images/marketplaces/<id>.png`, square and at least 96 pixels; without it, there is a small shop.
class MarketLogo extends StatelessWidget {
  const MarketLogo(this.marketplace, {super.key, this.size = 28});
  final String marketplace;
  final double size;

  @override
  Widget build(BuildContext context) => ExcludeSemantics(
    child: Container(
      width: size,
      height: size,
      clipBehavior: Clip.antiAlias,
      // White in dark mode too: the logos are drawn for it.
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(size * 0.25),
        border: Border.all(color: context.colors.outlineVariant),
      ),
      child: Image.asset(
        'images/marketplaces/$marketplace.png',
        filterQuality: FilterQuality.medium,
        errorBuilder: (_, _, _) => Icon(Icons.storefront_outlined, size: size * 0.65, color: Colors.black54),
      ),
    ),
  );
}
