# Copyright 2020-2026 The Manifold Authors; modifications Copyright 2026 Aner Cohen.
# Licensed under the Apache License, Version 2.0 (see packages/desktop/licenses/spdx/Apache-2.0.txt).
#
# Manifold 3.5.4's Manifold::Decompose (src/constructors.cpp), made linear: it
# built each connected piece from a pass over every vertex and every face of
# the whole, the faces' asking NumTri(), a lock, each time round, so a solid
# of n triangles in k pieces took k × n of both (a rebuild against a mesh
# file it copies, whose differences are thousands of slivers: 36 s of
# compare_model). The pieces' vertices and faces are sorted out in one pass
# each, in the same order, and each piece made of them as before, so every
# piece is the one it was. Run by engine/setup.sh on the source it unpacks
# (`cmake -DSOURCE=<manifold> -P decompose.cmake`); a source this does not
# match fails it.
set(file "${SOURCE}/src/constructors.cpp")
file(READ "${file}" text)
set(old [=[  const int numVert = NumVert();
  std::vector<Manifold> meshes;
  for (int i = 0; i < numComponents; ++i) {
    auto impl = std::make_shared<Impl>();
    // inherit original object's precision
    impl->epsilon_ = pImpl_->epsilon_;
    impl->tolerance_ = pImpl_->tolerance_;

    Vec<int> vertNew2Old(numVert);
    const int nVert =
        copy_if(countAt(0), countAt(numVert), vertNew2Old.begin(),
                [i, &vertLabel](int v) { return vertLabel[v] == i; }) -
        vertNew2Old.begin();
    impl->vertPos_.resize(nVert);
    impl->vertNormal_.resize(nVert);
    vertNew2Old.resize(nVert);
    gather(vertNew2Old.begin(), vertNew2Old.end(), pImpl_->vertPos_.begin(),
           impl->vertPos_.begin());
    gather(vertNew2Old.begin(), vertNew2Old.end(), pImpl_->vertNormal_.begin(),
           impl->vertNormal_.begin());

    Vec<int> faceNew2Old;
    faceNew2Old.reserve(NumTri());
    const auto& halfedge = pImpl_->halfedge_;
    for (size_t face = 0; face < NumTri(); ++face) {
      if (vertLabel[halfedge.Start(static_cast<int>(3 * face))] == i) {
        faceNew2Old.push_back(static_cast<int>(face));
      }
    }

    if (faceNew2Old.empty()) continue;
]=])
set(new [=[  // Modified from upstream Manifold 3.5.4 (Apache-2.0 section 4(b)):
  // partition vertices and faces in one linear pass per mesh instead of O(k*n).
  const int numVert = NumVert();
  const size_t numTri = NumTri();
  const auto& halfedge = pImpl_->halfedge_;
  // Each component's vertices and faces, in their order, sorted out in one
  // pass over each, where each component made its own pass over them all.
  std::vector<std::vector<int>> vertsOf(numComponents), facesOf(numComponents);
  for (int v = 0; v < numVert; ++v) vertsOf[vertLabel[v]].push_back(v);
  for (size_t face = 0; face < numTri; ++face) {
    facesOf[vertLabel[halfedge.Start(static_cast<int>(3 * face))]].push_back(
        static_cast<int>(face));
  }
  std::vector<Manifold> meshes;
  for (int i = 0; i < numComponents; ++i) {
    auto impl = std::make_shared<Impl>();
    // inherit original object's precision
    impl->epsilon_ = pImpl_->epsilon_;
    impl->tolerance_ = pImpl_->tolerance_;

    Vec<int> vertNew2Old(vertsOf[i]);
    const int nVert = static_cast<int>(vertNew2Old.size());
    impl->vertPos_.resize(nVert);
    impl->vertNormal_.resize(nVert);
    gather(vertNew2Old.begin(), vertNew2Old.end(), pImpl_->vertPos_.begin(),
           impl->vertPos_.begin());
    gather(vertNew2Old.begin(), vertNew2Old.end(), pImpl_->vertNormal_.begin(),
           impl->vertNormal_.begin());

    Vec<int> faceNew2Old(facesOf[i]);

    if (faceNew2Old.empty()) continue;
]=])
string(FIND "${text}" "${old}" at)
if(at EQUAL -1)
  message(FATAL_ERROR "${file} is not Manifold 3.5.4's: its Decompose is not the one this rewrites")
endif()
string(REPLACE "${old}" "${new}" text "${text}")
file(WRITE "${file}" "${text}")
