//! 仅用于选择依赖；实验室网页不打包这些库。
use i_overlay::{
    core::{fill_rule::FillRule, overlay_rule::OverlayRule},
    float::single::SingleFloatOverlay,
};
use kurbo::{Affine, Point};
use lyon_tessellation::{
    math::point, path::Path, BuffersBuilder, StrokeOptions, StrokeTessellator, StrokeVertex,
    VertexBuffers,
};
use rstar::{RTree, AABB};
use tiny_skia::{FillRule as PaintRule, Paint, PathBuilder, Pixmap, Transform};

fn area(ring: &[[f64; 2]]) -> f64 {
    ring.iter()
        .zip(ring.iter().cycle().skip(1))
        .map(|(p, q)| p[0] * q[1] - q[0] * p[1])
        .sum::<f64>()
        .abs()
        / 2.0
}

fn main() {
    let stroke = [[0., -1.], [100., -1.], [100., 1.], [0., 1.]];
    let band = [[40., -2.], [60., -2.], [60., 2.], [40., 2.]];
    let visible = stroke.overlay(&band, OverlayRule::Difference, FillRule::EvenOdd);
    let remaining: f64 = visible.iter().map(|shape| area(&shape[0])).sum();
    assert!((remaining - 160.).abs() < 1e-4);
    let hole = [[30., -0.5], [70., -0.5], [70., 0.5], [30., 0.5]];
    let intact = stroke.overlay(&hole, OverlayRule::Difference, FillRule::EvenOdd);
    assert_eq!(intact.len(), 1);
    assert_eq!(intact[0].len(), 2);
    assert!((area(&intact[0][0]) - area(&intact[0][1]) - 160.).abs() < 1e-4);

    let moved = Affine::translate((20., 10.));
    let bounds = visible
        .iter()
        .map(|shape| {
            let points: Vec<_> = shape[0]
                .iter()
                .map(|&[x, y]| {
                    let p = moved * Point::new(x, y);
                    [p.x, p.y]
                })
                .collect();
            rstar::primitives::Rectangle::from_aabb(AABB::from_points(&points))
        })
        .collect::<Vec<_>>();
    // E1 的剩余区域恰是矩形，此处才可直接以包围盒判断。
    for boxes in [bounds.clone(), bounds.into_iter().rev().collect()] {
        let tree = RTree::bulk_load(boxes);
        for (p, expected) in [
            ([30., 10.], true),
            ([110., 10.], true),
            ([70., 10.], false),
            ([30., 0.], false),
        ] {
            assert_eq!(tree.locate_at_point(p).is_some(), expected);
        }
    }

    let mut path = Path::builder_with_attributes(1);
    path.begin(point(0., 0.), &[2.]);
    path.line_to(point(100., 0.), &[10.]);
    path.end(false);
    let mut geometry: VertexBuffers<[f32; 2], u16> = VertexBuffers::new();
    StrokeTessellator::new()
        .tessellate_path(
            &path.build(),
            &StrokeOptions::default()
                .with_line_width(1.)
                .with_variable_line_width(0),
            &mut BuffersBuilder::new(&mut geometry, |v: StrokeVertex| v.position().to_array()),
        )
        .unwrap();
    println!("variable-width butt caps: {:?}", geometry.vertices);
    // 变宽边界是两端圆的公切线。垂直于边界量半径，不能直接取端面 y。
    for sign in [1.0, -1.0] {
        let ordinate = |x: f32| {
            geometry
                .vertices
                .iter()
                .find(|v| (v[0] - x).abs() < 1e-4 && v[1] * sign > 0.0)
                .expect("缺少截面端点")[1]
        };
        let start = ordinate(0.0);
        let end = ordinate(100.0);
        let length = (end - start).hypot(100.0);
        for (offset, radius) in [(start, 1.0), (end, 5.0)] {
            assert!((offset.abs() * 100.0 / length - radius).abs() < 1e-4);
        }
    }

    let mut mask = Pixmap::new(40, 40).unwrap();
    let mut paint = Paint::default();
    paint.set_color_rgba8(10, 10, 10, 128);
    let mut line = PathBuilder::new();
    for _ in 0..2 {
        line.move_to(5., 5.);
        line.line_to(35., 5.);
        line.line_to(35., 35.);
        line.line_to(5., 35.);
        line.close();
    }
    let overlap = line.finish().unwrap();
    mask.fill_path(
        &overlap,
        &paint,
        PaintRule::Winding,
        Transform::identity(),
        None,
    );
    let once = mask.pixel(20, 20).unwrap().alpha();
    mask.fill_path(
        &overlap,
        &paint,
        PaintRule::Winding,
        Transform::identity(),
        None,
    );
    let twice = mask.pixel(20, 20).unwrap().alpha();
    assert_eq!((once, twice), (128, 192));
    println!("cut area={remaining} retained hole=yes moved E1=ok variable radii=1/5 alpha={once}/{twice}");
}
